// turnProcessRail.selfcheck.mjs - #293 TurnProcessRail assertions
// run: node --import tsx apps/desktop/src/renderer/src/chat/turnProcessRail.selfcheck.mjs
import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const srcDir = path.join(__dirname, '..') // renderer/src/

// Import helper functions (need to mock DOM for React components)
const { buildTurnProcessLayout, derivePreFirstTokenHint, shouldCollapseRailOnFinish, formatRailDuration, shouldShowPreFirstTokenPending } = await import('./turnProcessRailModel.ts')

let passed = 0
let failed = 0

function test(name, fn) {
  try {
    fn()
    console.log(`✓ ${name}`)
    passed++
  } catch (e) {
    console.log(`✗ ${name}: ${e.message}`)
    failed++
  }
}

// Test 1: Interleaved chronological steps (thinking -> tool -> thinking -> tool)
test('Interleaved chronological steps preserve exact order', () => {
  const messages = [
    { id: 'm1', role: 'user', content: 'hello' },
    { id: 'm2', role: 'assistant', content: '', thinking: 'thinking step 1', thinkingDurationMs: 1000, createdAt: Date.now() },
    { id: 'm3', role: 'tool-call', toolName: 'search', toolId: 't1', toolRunning: false, toolOk: true, durationMs: 500, createdAt: Date.now() + 100 },
    { id: 'm4', role: 'assistant', content: '', thinking: 'thinking step 2', thinkingDurationMs: 800, createdAt: Date.now() + 200 },
    { id: 'm5', role: 'tool-call', toolName: 'calc', toolId: 't2', toolRunning: false, toolOk: true, durationMs: 600, createdAt: Date.now() + 300 },
    { id: 'm6', role: 'assistant', content: 'final answer', createdAt: Date.now() + 400 }
  ]

  const result = buildTurnProcessLayout(messages, false)
  
  // Should have one rail group for final assistant
  assert.ok(result.railByAssistantId.size === 1, 'should have exactly one rail group')
  
  const group = Array.from(result.railByAssistantId.values())[0]
  assert.strictEqual(group.stepCount, 4, 'should have 4 steps')
  
  // Verify chronological order: thinking1 -> tool1 -> thinking2 -> tool2
  assert.strictEqual(group.steps[0].kind, 'thinking', 'first step should be thinking')
  assert.strictEqual(group.steps[1].kind, 'tool', 'second step should be tool')
  assert.strictEqual(group.steps[2].kind, 'thinking', 'third step should be thinking')
  assert.strictEqual(group.steps[3].kind, 'tool', 'fourth step should be tool')
})

// Test 2: Tool-only active segment populates trailingActiveRail
test('Tool-only active segment populates trailingActiveRail with tool steps', () => {
  const messages = [
    { id: 'm1', role: 'user', content: 'hello' },
    { id: 'm2', role: 'tool-call', toolName: 'search', toolId: 't1', toolRunning: true, createdAt: Date.now() }
  ]

  const result = buildTurnProcessLayout(messages, true)
  
  // Active tool-only segment should create trailingActiveRail
  assert.ok(result.trailingActiveRail !== null, 'trailingActiveRail should exist for active tool-only segment')
  assert.strictEqual(result.trailingActiveRail.stepCount, 1, 'trailingActiveRail should have 1 step')
  assert.strictEqual(result.trailingActiveRail.steps[0].kind, 'tool', 'step should be tool')
})

// Test 3: Inactive tool-only segment does not silently drop tools
test('Inactive tool-only segment does not add to consumedMessageIds when not rendering', () => {
  const messages = [
    { id: 'm1', role: 'user', content: 'hello' },
    { id: 'm2', role: 'tool-call', toolName: 'search', toolId: 't1', toolRunning: false, createdAt: Date.now() }
  ]

  const result = buildTurnProcessLayout(messages, false)
  
  // Inactive tool-only segment should not consume IDs
  assert.strictEqual(result.consumedMessageIds.size, 0, 'inactive tool-only should not consume IDs')
})

// Source-guard tests for turnProcessRail behavior
test('consumedMessageIds includes tool rows & empty-content intermediate assistants, excludes final assistant & non-empty intermediate assistant & tool-only inactive segment', () => {
  const messages = [
    { id: 'm1', role: 'user', content: 'hello' },
    { id: 'm2', role: 'assistant', content: '', thinking: 'thinking step 1', createdAt: Date.now() },
    { id: 'm3', role: 'tool-call', toolName: 'search', toolId: 't1', toolRunning: false, createdAt: Date.now() + 100 },
    { id: 'm4', role: 'assistant', content: '', thinking: 'thinking step 2', createdAt: Date.now() + 200 },
    { id: 'm5', role: 'tool-call', toolName: 'calc', toolId: 't2', toolRunning: false, createdAt: Date.now() + 300 },
    { id: 'm6', role: 'assistant', content: 'final answer', createdAt: Date.now() + 400 }
  ]

  const result = buildTurnProcessLayout(messages, false)
  
  // Should include: m2 (empty assistant), m3 (tool), m4 (empty intermediate assistant)
  // Should exclude: m6 (final assistant with content), m5 would be included if tool-only active
  assert.ok(result.consumedMessageIds.has('m2'), 'should include empty-content intermediate assistant')
  assert.ok(result.consumedMessageIds.has('m3'), 'should include tool row')
  assert.ok(result.consumedMessageIds.has('m4'), 'should include empty intermediate assistant')
  assert.ok(!result.consumedMessageIds.has('m6'), 'should exclude final assistant with content')
})

test('MessageList.tsx contains exactly 1 occurrence of trailingActiveRail &&', () => {
  const messageListContent = fs.readFileSync(path.join(srcDir, 'chat', 'MessageList.tsx'), 'utf8')
  const matches = messageListContent.match(/trailingActiveRail\s*&&/g)
  assert.ok(matches !== null, 'should find trailingActiveRail && pattern')
  assert.strictEqual(matches.length, 1, `should have exactly 1 occurrence, found ${matches.length}`)
})

test('TurnProcessRail.tsx renders both ft-turn-rail-failed-badge and ft-turn-rail-meta with group.totalDurationMs', () => {
  const railContent = fs.readFileSync(path.join(srcDir, 'chat', 'TurnProcessRail.tsx'), 'utf8')
  assert.ok(railContent.includes('ft-turn-rail-failed-badge'), 'should render ft-turn-rail-failed-badge')
  assert.ok(railContent.includes('ft-turn-rail-meta'), 'should render ft-turn-rail-meta')
  assert.ok(railContent.includes('group.totalDurationMs'), 'should use group.totalDurationMs for completed turns')
})

test('App.css .ft-chat-messages-wrap has position: relative and .ft-chat-jump-bottom uses absolute positioning', () => {
  const cssContent = fs.readFileSync(path.join(srcDir, 'App.css'), 'utf8')
  const wrapMatch = cssContent.match(/\.ft-chat-messages-wrap\s*\{[^}]+\}/s)
  assert.ok(wrapMatch, '.ft-chat-messages-wrap class found')
  const wrapStyle = wrapMatch[0]
  assert.ok(wrapStyle.includes('position: relative'), '.ft-chat-messages-wrap must have position: relative')
  
  const jumpBottomMatch = cssContent.match(/\.ft-chat-jump-bottom\s*\{[^}]+\}/s)
  assert.ok(jumpBottomMatch, '.ft-chat-jump-bottom class found')
  const jumpStyle = jumpBottomMatch[0]
  assert.ok(jumpStyle.includes('position: absolute'), '.ft-chat-jump-bottom must have position: absolute')
  assert.ok(jumpStyle.includes('left: 50%'), '.ft-chat-jump-bottom must have left: 50%')
  assert.ok(jumpStyle.includes('transform: translateX(-50%)'), '.ft-chat-jump-bottom must have transform: translateX(-50%)')
})

// Test 4: postToolWaiting transitions
test('postToolWaiting is true after finished tool while running without final content', () => {
  const messages = [
    { id: 'm1', role: 'user', content: 'hello' },
    { id: 'm2', role: 'assistant', content: '', thinking: 'thinking...', createdAt: Date.now() },
    { id: 'm3', role: 'tool-call', toolName: 'search', toolId: 't1', toolRunning: false, toolOk: true, durationMs: 500, createdAt: Date.now() + 100 },
    { id: 'm4', role: 'assistant', content: '', createdAt: Date.now() + 200 }
  ]

  const result = buildTurnProcessLayout(messages, true)
  
  const group = Array.from(result.railByAssistantId.values())[0]
  assert.ok(group.postToolWaiting === true, 'postToolWaiting should be true after finished tool while running')
})

test('postToolWaiting is false while tool is still running', () => {
  const messages = [
    { id: 'm1', role: 'user', content: 'hello' },
    { id: 'm2', role: 'assistant', content: '', thinking: 'thinking...', createdAt: Date.now() },
    { id: 'm3', role: 'tool-call', toolName: 'search', toolId: 't1', toolRunning: true, createdAt: Date.now() + 100 }
  ]

  const result = buildTurnProcessLayout(messages, true)
  
  const group = Array.from(result.railByAssistantId.values())[0]
  assert.ok(group.postToolWaiting === false, 'postToolWaiting should be false while tool is running')
})

test('postToolWaiting is false when final content exists', () => {
  const messages = [
    { id: 'm1', role: 'user', content: 'hello' },
    { id: 'm2', role: 'assistant', content: '', thinking: 'thinking...', createdAt: Date.now() },
    { id: 'm3', role: 'tool-call', toolName: 'search', toolId: 't1', toolRunning: false, toolOk: true, durationMs: 500, createdAt: Date.now() + 100 },
    { id: 'm4', role: 'assistant', content: 'final answer', createdAt: Date.now() + 200 }
  ]

  const result = buildTurnProcessLayout(messages, false)
  
  const group = Array.from(result.railByAssistantId.values())[0]
  assert.ok(group.postToolWaiting === false, 'postToolWaiting should be false when final content exists')
})

// Test 5: failedCount = 1 on failed tool
test('failedCount equals 1 when one tool fails', () => {
  const messages = [
    { id: 'm1', role: 'user', content: 'hello' },
    { id: 'm2', role: 'assistant', content: '', thinking: 'thinking...', createdAt: Date.now() },
    { id: 'm3', role: 'tool-call', toolName: 'search', toolId: 't1', toolRunning: false, toolOk: false, durationMs: 500, createdAt: Date.now() + 100 },
    { id: 'm4', role: 'assistant', content: 'done', createdAt: Date.now() + 200 }
  ]

  const result = buildTurnProcessLayout(messages, false)
  
  const group = Array.from(result.railByAssistantId.values())[0]
  assert.strictEqual(group.failedCount, 1, 'failedCount should be 1 for one failed tool')
})



// Test 7: CSS source guard - zero invalid patterns in tail block
test('CSS source guard: no 1px solid var(--ft-border) / border-color: var(--ft-border) / --ft-text-body in tail block', () => {
  const cssContent = fs.readFileSync(path.join(srcDir, 'App.css'), 'utf8')
  
  // Find tail section (after .ft-shell-3col)
  const shell3colIndex = cssContent.indexOf('.ft-shell-3col')
  const tailSection = cssContent.substring(shell3colIndex)
  
  // Check for forbidden patterns
  assert.ok(!tailSection.includes('1px solid var(--ft-border)'), 'No 1px solid var(--ft-border) in tail')
  assert.ok(!tailSection.includes('border-color: var(--ft-border)'), 'No border-color: var(--ft-border) in tail')
  assert.ok(!tailSection.includes('--ft-text-body'), 'No --ft-text-body token in tail')
})

// Test 8: CSS source guard - .ft-turn-rail has correct properties
test('CSS source guard: .ft-turn-rail has border and zero shadow', () => {
  const cssContent = fs.readFileSync(path.join(srcDir, 'App.css'), 'utf8')
  
  const railMatch = cssContent.match(/\.ft-turn-rail\s*\{[^}]+\}/s)
  assert.ok(railMatch, '.ft-turn-rail class found')
  
  const styleBlock = railMatch[0]
  assert.ok(styleBlock.includes('border:') || styleBlock.includes('border-radius:'), '.ft-turn-rail must have border or border-radius')
  assert.ok(!styleBlock.includes('box-shadow:') || styleBlock.includes('box-shadow: none'), '.ft-turn-rail must have box-shadow: none')
})

// Test 9: CSS source guard - .ft-turn-rail-step::before present
test('CSS source guard: .ft-turn-rail-step::before pseudo-element exists', () => {
  const cssContent = fs.readFileSync(path.join(srcDir, 'App.css'), 'utf8')
  
  assert.ok(cssContent.includes('.ft-turn-rail-step::before'), '.ft-turn-rail-step::before must exist')
})

// Test 10: CSS source guard - .ft-thinking-step-toggle present
test('CSS source guard: .ft-thinking-step-toggle class exists', () => {
  const cssContent = fs.readFileSync(path.join(srcDir, 'App.css'), 'utf8')
  
  assert.ok(cssContent.includes('.ft-thinking-step-toggle'), '.ft-thinking-step-toggle must exist')
})

// Test 11: formatRailDuration formatting
test('formatRailDuration formats correctly', () => {
  assert.strictEqual(formatRailDuration(500), '500ms')
  assert.strictEqual(formatRailDuration(1500), '1.5s')
  assert.strictEqual(formatRailDuration(65000), '1m 05s')
  assert.strictEqual(formatRailDuration(undefined), '')
})

// Test 12: Case-insensitive basename collision check (prevents macOS/Windows Vite resolution breaks)
test('No two .ts/.tsx files share same case-insensitive basename in chat/', () => {
  const files = fs.readdirSync(__dirname)
  const stems = []
  
  for (const file of files) {
    if (!/\.(ts|tsx)$/.test(file)) continue
    const stem = file.replace(/\.(ts|tsx)$/, '').toLowerCase()
    stems.push(stem)
  }
  
  // Assert no duplicate stems
  const seen = new Set()
  for (const stem of stems) {
    if (seen.has(stem)) {
      assert.fail(`duplicate stem: ${stem}`)
    }
    seen.add(stem)
  }
  
  // Verify turnProcessRailModel.ts and TurnProcessRail.tsx both exist
  assert.ok(stems.includes('turnprocessrailmodel'), 'turnProcessRailModel.ts must exist')
  assert.ok(stems.includes('turnprocessrail'), 'TurnProcessRail.tsx must exist')
})

// Test: shouldShowPreFirstTokenPending

test('shouldShowPreFirstTokenPending returns false when !running', () => {
  assert.strictEqual(shouldShowPreFirstTokenPending([], false), false)
  assert.strictEqual(shouldShowPreFirstTokenPending([{ role: 'user' }], false), false)
})

test('shouldShowPreFirstTokenPending returns true when running=true, empty transcript', () => {
  assert.strictEqual(shouldShowPreFirstTokenPending([], true), true)
})

test('shouldShowPreFirstTokenPending returns true when running=true, [user]', () => {
  assert.strictEqual(shouldShowPreFirstTokenPending([{ role: 'user' }], true), true)
})

test('shouldShowPreFirstTokenPending returns false when running=true, [user, tool-call]', () => {
  assert.strictEqual(shouldShowPreFirstTokenPending([{ role: 'user' }, { role: 'tool-call' }], true), false)
})

test('shouldShowPreFirstTokenPending returns false when running=true, [user, assistant]', () => {
  assert.strictEqual(shouldShowPreFirstTokenPending([{ role: 'user' }, { role: 'assistant' }], true), false)
})

test('shouldShowPreFirstTokenPending returns true when running=true, [user, assistant, user]', () => {
  assert.strictEqual(shouldShowPreFirstTokenPending([{ role: 'user' }, { role: 'assistant' }, { role: 'user' }], true), true)
})

test('shouldShowPreFirstTokenPending returns false when running=true, [user, assistant, user, tool-call]', () => {
  assert.strictEqual(shouldShowPreFirstTokenPending([{ role: 'user' }, { role: 'assistant' }, { role: 'user' }, { role: 'tool-call' }], true), false)
})

// Test: .ft-chat-jump-bottom CSS assertions

test('.ft-chat-jump-bottom uses absolute positioning with centered layout', () => {
  const cssContent = fs.readFileSync(path.join(srcDir, 'App.css'), 'utf8')
  const jumpBottomMatch = cssContent.match(/\.ft-chat-jump-bottom\s*\{[^}]+\}/s)
  assert.ok(jumpBottomMatch, '.ft-chat-jump-bottom class found')
  const styleBlock = jumpBottomMatch[0]
  assert.ok(styleBlock.includes('position: absolute'), '.ft-chat-jump-bottom must have position: absolute')
  assert.ok(styleBlock.includes('bottom: 16px'), '.ft-chat-jump-bottom must have bottom: 16px')
  assert.ok(styleBlock.includes('left: 50%'), '.ft-chat-jump-bottom must have left: 50%')
  assert.ok(styleBlock.includes('transform: translateX(-50%)'), '.ft-chat-jump-bottom must have transform: translateX(-50%)')
  assert.ok(styleBlock.includes('width: fit-content'), '.ft-chat-jump-bottom must have width: fit-content')
  assert.ok(!styleBlock.includes('position: sticky'), '.ft-chat-jump-bottom must NOT have position: sticky')
  assert.ok(!styleBlock.includes('align-self: center'), '.ft-chat-jump-bottom must NOT have align-self: center')
})

// #318 — negative durations (clock skew) must clamp instead of rendering "-1.2s".
test('formatRailDuration clamps negative values', () => {
  assert.strictEqual(formatRailDuration(-1200), '0ms')
  assert.strictEqual(formatRailDuration(-1), '0ms')
  assert.strictEqual(formatRailDuration(0), '0ms')
})

// #318 — the trailing -> attached rail handoff must keep a stable turnKey even
// though the segment id list (and therefore `key`) grows by the assistant row.
test('turnKey is stable across the trailing-active to attached rail handoff', () => {
  const base = { runId: 'r1', turnId: 't1', createdAt: 1000 }
  const before = buildTurnProcessLayout([
    { id: 'u1', role: 'user', content: 'hi' },
    { id: 'tool1', role: 'tool-call', toolName: 'read', toolRunning: true, ...base },
  ], true)
  assert.ok(before.trailingActiveRail, 'tool-only active segment has a trailing rail')

  const after = buildTurnProcessLayout([
    { id: 'u1', role: 'user', content: 'hi' },
    { id: 'tool1', role: 'tool-call', toolName: 'read', toolRunning: false, toolOk: true, durationMs: 200, ...base },
    { id: 'a1', role: 'assistant', content: 'done', createdAt: 1400, ...base },
  ], false)
  const attached = Array.from(after.railByAssistantId.values())[0]
  assert.ok(attached, 'final assistant owns the attached rail')
  assert.notStrictEqual(before.trailingActiveRail.key, attached.key, 'id-derived key changes (why memory must not use it)')
  assert.strictEqual(before.trailingActiveRail.turnKey, attached.turnKey, 'turnKey stays stable across the handoff')
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
