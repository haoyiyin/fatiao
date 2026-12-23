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
const { uniqueArtifactIds } = await import('../state/sessionHistory.ts')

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

// ── U5 — chronological placement, real elapsed duration, bubble meta ──
// Run 1: a multi-stage turn must produce ONE rail per non-empty assistant
// milestone, each attached directly above ITS bubble, never one giant rail
// below every narration line.
test('U5 multi-stage narration splits into chronological per-reply rails', () => {
  const T = 1_700_000_000_000
  const messages = [
    { id: 'u1', role: 'user', content: '换个头像', createdAt: T - 5000 },
    { id: 'a1', role: 'assistant', content: 'Chrome 可用，我先打开浏览器。', thinking: '准备浏览器', thinkingStartedAt: T, thinkingDurationMs: 2000, createdAt: T + 2000 },
    { id: 'tool1', role: 'tool-call', toolName: 'browser.open', toolRunning: false, toolOk: true, durationMs: 3000, createdAt: T + 2200 },
    { id: 'a2', role: 'assistant', content: '', thinking: '渲染中', thinkingStartedAt: T + 5000, thinkingDurationMs: 4000, createdAt: T + 5000 },
    { id: 'tool2', role: 'tool-call', toolName: 'browser.render', toolRunning: false, toolOk: true, durationMs: 1000, createdAt: T + 9000 },
    { id: 'a3', role: 'assistant', content: '渲染成功了，现在把头像应用到「Fatiao」。', thinking: '应用头像', thinkingStartedAt: T + 10000, thinkingDurationMs: 1500, createdAt: T + 11500 },
    { id: 'tool3', role: 'tool-call', toolName: 'fs.write', toolRunning: false, toolOk: true, durationMs: 500, createdAt: T + 11600 },
    { id: 'a4', role: 'assistant', content: '搞定了 🐕', createdAt: T + 12200 },
  ]

  const result = buildTurnProcessLayout(messages, false)

  // Segment 1 is [a1] (no tool rows) → its thinking is shown by the bubble itself.
  assert.strictEqual(result.railByAssistantId.has('a1'), false, 'thinking-only milestone owns no rail')
  // Segment 2 is [tool1, a2, tool2, a3] → rail above the narration a3.
  const railA3 = result.railByAssistantId.get('a3')
  assert.ok(railA3, 'intermediate narration that has preceding work owns a rail')
  assert.deepStrictEqual(
    railA3.steps.map((s) => (s.kind === 'tool' ? `tool:${s.message.id}` : `thinking:${s.id}`)),
    ['tool:tool1', 'thinking:a2', 'tool:tool2', 'thinking:a3'],
    'rail above a3 holds exactly the work that led to a3, in order',
  )
  // Segment 3 is [tool3, a4] → rail above the final answer, containing ONLY tool3.
  const railA4 = result.railByAssistantId.get('a4')
  assert.ok(railA4, 'final answer keeps its own rail')
  assert.deepStrictEqual(
    railA4.steps.map((s) => (s.kind === 'tool' ? `tool:${s.message.id}` : `thinking:${s.id}`)),
    ['tool:tool3'],
    'later steps never get dragged into an earlier narration rail',
  )
  assert.ok(railA4.steps[0].message.createdAt >= T + 11500, 'rails are chronological (a4 rail starts after a3 narrated)')
  // Distinct sub-segments of the same runId:turnId must not collide in railUiMemory.
  assert.notStrictEqual(railA3.turnKey, railA4.turnKey, 'sibling sub-segments have distinct turnKeys')
  // The milestone assistant's own thinking is rendered by the rail (suppressed in the bubble).
  assert.ok(result.suppressOwnThinkingIds.has('a3'), 'the rail-owning milestone suppresses its own thinking block')
  assert.ok(!result.suppressOwnThinkingIds.has('a2'), 'intermediate empty assistant keeps its own thinking block')
  assert.strictEqual(result.trailingActiveRail, null, 'a finished turn has no trailing rail')
})

// Run 2: live mid-turn — the narration gets the first rail, the still-running
// tool must land in `trailingActiveRail` BELOW it, not above.
test('U5 live mid-turn attaches first rail to narration and trails the new running tool', () => {
  const T = 1_700_000_000_000
  const messages = [
    { id: 'u1', role: 'user', content: '换个头像', createdAt: T - 100 },
    { id: 'a1', role: 'assistant', content: 'Chrome 可用，我先打开浏览器。', thinking: '准备浏览器', thinkingStartedAt: T, thinkingDurationMs: 900, createdAt: T + 900, runId: 'r1', turnId: 't1' },
    { id: 'tool1', role: 'tool-call', toolName: 'browser.open', toolRunning: true, createdAt: T + 1000, runId: 'r1', turnId: 't1' },
  ]

  const result = buildTurnProcessLayout(messages, true)

  assert.strictEqual(result.railByAssistantId.size, 0, 'no rail is attached to a narration whose only step is its own thinking')
  assert.ok(result.trailingActiveRail, 'the running tool trails the narration as its own rail')
  assert.deepStrictEqual(
    result.trailingActiveRail.steps.map((s) => (s.kind === 'tool' ? `tool:${s.message.id}` : `thinking:${s.id}`)),
    ['tool:tool1'],
    'the trailing rail holds ONLY the post-narration running tool',
  )
  assert.strictEqual(result.trailingActiveRail.isActive, true, 'the trailing rail is the active one')
  assert.ok(result.consumedMessageIds.has('tool1'), 'the running tool row is consumed by the trailing rail')
})

// Run 3: the 4m 38s vs 8.8s bug — 20 steps, ONE with an explicit durationMs, a
// multi-minute wall-clock span in between.
test('U5 totalDurationMs reflects the real wall-clock span when only 1 of 20 steps is measured', () => {
  const T = 1_700_000_000_000
  const messages = [
    { id: 'u1', role: 'user', content: '换个头像', createdAt: T - 4000 },
    ...Array.from({ length: 20 }, (_, i) => ({
      id: `tool${i}`,
      role: 'tool-call',
      toolName: 'browser.step',
      toolRunning: false,
      toolOk: true,
      createdAt: T + i * 13_000,
      ...(i === 0 ? { durationMs: 1000 } : {}),
    })),
    { id: 'a1', role: 'assistant', content: '搞定了 🐕', createdAt: T + 278_000 },
  ]

  const group = Array.from(buildTurnProcessLayout(messages, false).railByAssistantId.values())[0]
  assert.ok(group, 'the turn owns a rail')
  assert.strictEqual(group.stepCount, 20, 'all 20 tool steps are in the rail')
  assert.ok(group.totalDurationMs >= 278_000, `span wins over the 1s step sum (got ${group.totalDurationMs})`)
  assert.strictEqual(group.totalDurationMs, 278_000, 'span = last end - first start')
  assert.strictEqual(formatRailDuration(group.totalDurationMs), '4m 38s', 'renders the real 4m 38s, not 8.8s')
  // The concrete real-session stage: a 06:52:38 write → 06:54:53 narration.
  const stage = Array.from(buildTurnProcessLayout([
    { id: 'u9', role: 'user', content: '换个头像', createdAt: T - 1000 },
    { id: 'w1', role: 'tool-call', toolName: 'fs.write', toolRunning: false, toolOk: true, createdAt: T },
    { id: 'a9', role: 'assistant', content: '渲染成功了', createdAt: T + 135_700 },
  ], false).railByAssistantId.values())[0]
  assert.strictEqual(formatRailDuration(stage.totalDurationMs), '2m 16s', 'the 06:52:38→06:54:53 stage renders 2m 16s, not 8.8s')
  // Never negative, even with reversed/zero timestamps.
  const weird = Array.from(buildTurnProcessLayout([
    { id: 'w1', role: 'tool-call', toolName: 'x', toolRunning: false, createdAt: 0, durationMs: 0 },
    { id: 'w2', role: 'assistant', content: 'ok', createdAt: 0 },
  ], false).railByAssistantId.values())[0]
  assert.strictEqual(weird.totalDurationMs, undefined, 'no measurable span yields no duration')
})

// Run 4: the thinking step must carry a real start timestamp, and the rail must
// use it for live elapsed time (it used to hard-code `undefined` → timer reset).
test('U5 ThinkingStep.startedAt is populated from thinkingStartedAt ?? createdAt', () => {
  const T = 1_700_000_000_000
  const withStart = Array.from(buildTurnProcessLayout([
    { id: 'u1', role: 'user', content: 'hi', createdAt: T - 10 },
    { id: 'a1', role: 'assistant', content: '', thinking: 'hmm', thinkingStartedAt: T, thinkingDurationMs: 5500, createdAt: T + 10 },
    { id: 'tool1', role: 'tool-call', toolName: 'read', toolRunning: true, createdAt: T + 20 },
  ], true).railByAssistantId.values())[0]
  assert.ok(withStart, 'the thinking-before-tool turn owns a rail')
  const thinkingStep = withStart.steps.find((s) => s.kind === 'thinking')
  assert.ok(thinkingStep, 'thinking step present')
  assert.strictEqual(thinkingStep.startedAt, T, 'startedAt comes from thinkingStartedAt')
  assert.strictEqual(withStart.totalDurationMs, 5500, 'span covers thinking start → thinking end')

  const noStart = Array.from(buildTurnProcessLayout([
    { id: 'u2', role: 'user', content: 'hi', createdAt: T - 10 },
    { id: 'a2', role: 'assistant', content: '', thinking: 'hmm', createdAt: T + 500 },
    { id: 'tool2', role: 'tool-call', toolName: 'read', toolRunning: true, createdAt: T + 600 },
  ], true).railByAssistantId.values())[0]
  const fallbackStep = noStart.steps.find((s) => s.kind === 'thinking')
  assert.strictEqual(fallbackStep.startedAt, T + 500, 'startedAt falls back to createdAt')
})

test('U5 TurnProcessRail.tsx dates the live timer from firstStep.startedAt', () => {
  const railContent = fs.readFileSync(path.join(srcDir, 'chat', 'TurnProcessRail.tsx'), 'utf8')
  assert.ok(/createdAt = firstStep\.startedAt/.test(railContent), 'thinking steps use firstStep.startedAt')
  assert.ok(/firstStep\.message\.createdAt/.test(railContent), 'tool steps still use message.createdAt')
  assert.ok(!/thinking steps don't have createdAt/.test(railContent), 'the hard-coded undefined is gone')
  assert.ok(/setLiveMs\(Math\.max\(0, Date\.now\(\) - \(activeStartRef\.current \?\? Date\.now\(\)\)\)\)/.test(railContent), 'liveMs is seeded before the first 200ms tick')
})

// Run 5: the bottom badge must not contradict the rail, and a sub-50ms reply
// must not render a meaningless `0.0s`.
test('U5 MessageBubble suppresses ft-bubble-meta with a processRail and below 50ms', () => {
  const bubbleContent = fs.readFileSync(path.join(srcDir, 'chat', 'MessageBubble.tsx'), 'utf8')
  assert.ok(/function formatDuration\(ms: number\): string/.test(bubbleContent), 'formatDuration must stay (typewriterSeed depends on it)')
  const metaBlock = bubbleContent.match(/const metaBlock =[\s\S]{0,400}?\) : null/)
  assert.ok(metaBlock, 'metaBlock assignment found')
  const block = metaBlock[0]
  assert.ok(block.includes('!processRail'), 'no ft-bubble-meta when a processRail is already rendered')
  assert.ok(block.includes('message.durationMs >= 50'), 'sub-50ms durations are suppressed')
  assert.ok(block.includes("className=\"ft-bubble-meta\""), 'the badge itself is preserved')
})

// ── Issue #107 — hoist artifactIds from consumed intermediate assistant rows ──
test('#107 consumed empty intermediate assistant row hoists artifactIds onto final reply', () => {
  const messages = [
    { id: 'u1', role: 'user', content: 'import it', createdAt: 1 },
    { id: 'emptyAssistant', role: 'assistant', content: '', artifactIds: ['art_1'], createdAt: 2 },
    { id: 'tool1', role: 'tool-call', toolName: 'artifact.import', toolRunning: false, toolOk: true, createdAt: 3 },
    { id: 'finalReply', role: 'assistant', content: 'done', createdAt: 4 },
  ]
  const result = buildTurnProcessLayout(messages, false)
  assert.ok(result.consumedMessageIds.has('emptyAssistant'), 'empty intermediate assistant is consumed')
  assert.ok(result.consumedMessageIds.has('tool1'), 'tool row is consumed')
  assert.ok(!result.consumedMessageIds.has('finalReply'), 'final reply stays visible')
  assert.deepStrictEqual(result.hoistedArtifactIdsByAssistantId.get('finalReply'), ['art_1'])
  assert.strictEqual(result.hoistedArtifactIdsByAssistantId.has('emptyAssistant'), false)
  assert.deepStrictEqual(result.trailingArtifactIds, [])
})

test('#107 multiple intermediate empty rows collect chronological deduped artifactIds (including final overlap)', () => {
  const messages = [
    { id: 'u1', role: 'user', content: 'go', createdAt: 1 },
    { id: 'empty1', role: 'assistant', content: '  ', artifactIds: ['art_1', 'art_1', '', null, undefined], createdAt: 2 },
    { id: 'tool1', role: 'tool-call', toolName: 'artifact.create', toolRunning: false, toolOk: true, createdAt: 3 },
    { id: 'empty2', role: 'assistant', content: '', artifactIds: ['art_2', 'art_1'], createdAt: 4 },
    { id: 'tool2', role: 'tool-call', toolName: 'artifact.update', toolRunning: false, toolOk: true, createdAt: 5 },
    { id: 'finalReply', role: 'assistant', content: 'finished', artifactIds: ['art_2', 'art_3'], createdAt: 6 },
  ]
  const result = buildTurnProcessLayout(messages, false)
  assert.ok(result.consumedMessageIds.has('empty1'), 'first empty assistant consumed')
  assert.ok(result.consumedMessageIds.has('empty2'), 'second empty assistant consumed')
  assert.deepStrictEqual(
    result.hoistedArtifactIdsByAssistantId.get('finalReply'),
    ['art_1', 'art_2'],
    'first-occurrence chronological order, duplicates/blanks dropped',
  )
  assert.deepStrictEqual(
    uniqueArtifactIds([...(result.hoistedArtifactIdsByAssistantId.get('finalReply') ?? []), ...(messages[5].artifactIds ?? [])]),
    ['art_1', 'art_2', 'art_3'],
    'merge with final reply artifactIds stays deduped in order',
  )
})

test('#107 multi-milestone sub-segments attach hoisted artifacts strictly to their own final assistant', () => {
  const messages = [
    { id: 'u1', role: 'user', content: 'two stages', createdAt: 1 },
    { id: 'empty1', role: 'assistant', content: '', artifactIds: ['art_1'], createdAt: 2 },
    { id: 'tool1', role: 'tool-call', toolName: 'artifact.import', toolRunning: false, toolOk: true, createdAt: 3 },
    { id: 'reply1', role: 'assistant', content: 'stage one done', createdAt: 4 },
    { id: 'empty2', role: 'assistant', content: '', artifactIds: ['art_2'], createdAt: 5 },
    { id: 'tool2', role: 'tool-call', toolName: 'artifact.import', toolRunning: false, toolOk: true, createdAt: 6 },
    { id: 'reply2', role: 'assistant', content: 'stage two done', createdAt: 7 },
  ]
  const result = buildTurnProcessLayout(messages, false)
  assert.ok(result.consumedMessageIds.has('empty1'))
  assert.ok(result.consumedMessageIds.has('empty2'))
  assert.ok(result.railByAssistantId.has('reply1'), 'sub-segment 1 owns its rail')
  assert.ok(result.railByAssistantId.has('reply2'), 'sub-segment 2 owns its rail')
  assert.deepStrictEqual(result.hoistedArtifactIdsByAssistantId.get('reply1'), ['art_1'])
  assert.deepStrictEqual(result.hoistedArtifactIdsByAssistantId.get('reply2'), ['art_2'])
  assert.strictEqual(result.hoistedArtifactIdsByAssistantId.size, 2)
})

test('#107 running multi-step turn hoists art1 from consumed empty1 onto still-visible empty2', () => {
  const messages = [
    { id: 'u1', role: 'user', content: 'working', createdAt: 1 },
    { id: 'empty1', role: 'assistant', content: '', artifactIds: ['art_1'], createdAt: 2 },
    { id: 'tool1', role: 'tool-call', toolName: 'artifact.import', toolRunning: false, toolOk: true, createdAt: 3 },
    { id: 'empty2', role: 'assistant', content: '', createdAt: 4 },
    { id: 'tool2', role: 'tool-call', toolName: 'artifact.import', toolRunning: true, createdAt: 5 },
  ]
  const result = buildTurnProcessLayout(messages, true)
  assert.ok(result.consumedMessageIds.has('empty1'), 'empty1 consumed by the in-progress segment')
  assert.ok(!result.consumedMessageIds.has('empty2'), 'empty2 remains in paintMessages mid-turn')
  assert.deepStrictEqual(
    result.hoistedArtifactIdsByAssistantId.get('empty2'),
    ['art_1'],
    'artifact card stays visible on the still-rendered assistant row',
  )
  assert.strictEqual(result.trailingActiveRail, null, 'assistantRows exist, so the rail attaches to empty2')
})

test('#107 reload parity: hist-* empty thinking-only assistant row hoists identically', () => {
  const live = buildTurnProcessLayout([
    { id: 'u1', role: 'user', content: 'reload me', createdAt: 10 },
    { id: 'a-empty', role: 'assistant', content: '', thinking: 'importing', artifactIds: ['art_hist'], createdAt: 11 },
    { id: 'tool1', role: 'tool-call', toolName: 'artifact.import', toolRunning: false, toolOk: true, createdAt: 12 },
    { id: 'a-final', role: 'assistant', content: 'all set', createdAt: 13 },
  ], false)
  const reloaded = buildTurnProcessLayout([
    { id: 'hist-user', role: 'user', content: 'reload me', createdAt: 10 },
    { id: 'hist-thinking', role: 'assistant', content: '', thinking: 'importing', artifactIds: ['art_hist'], createdAt: 11 },
    { id: 'hist-tool', role: 'tool-call', toolName: 'artifact.import', toolRunning: false, toolOk: true, createdAt: 12 },
    { id: 'hist-reply', role: 'assistant', content: 'all set', createdAt: 13 },
  ], false)
  assert.ok(reloaded.consumedMessageIds.has('hist-thinking'), 'hist empty thinking-only row is consumed')
  assert.deepStrictEqual(reloaded.hoistedArtifactIdsByAssistantId.get('hist-reply'), ['art_hist'])
  assert.deepStrictEqual(
    reloaded.hoistedArtifactIdsByAssistantId.get('hist-reply'),
    live.hoistedArtifactIdsByAssistantId.get('a-final'),
    'reloaded and live layouts hoist identical artifact ids',
  )
})

test('#107 single-step turns without tool calls are unaffected', () => {
  const result = buildTurnProcessLayout([
    { id: 'u1', role: 'user', content: 'hi', createdAt: 1 },
    { id: 'a1', role: 'assistant', content: 'hello', artifactIds: ['art_own'], createdAt: 2 },
  ], false)
  assert.strictEqual(result.hoistedArtifactIdsByAssistantId.size, 0)
  assert.strictEqual(result.consumedMessageIds.size, 0)
  assert.deepStrictEqual(result.trailingArtifactIds, [])
})

test('#107 trailing active rail collects artifactIds from consumed segment rows, deduped', () => {
  const result = buildTurnProcessLayout([
    { id: 'u1', role: 'user', content: 'run', createdAt: 1 },
    { id: 'tool1', role: 'tool-call', toolName: 'artifact.import', toolRunning: true, artifactIds: ['art_t1', 'art_t1'], createdAt: 2 },
    { id: 'tool2', role: 'tool-call', toolName: 'artifact.import', toolRunning: true, artifactIds: ['art_t2', ''], createdAt: 3 },
  ], true)
  assert.ok(result.trailingActiveRail, 'tool-only active segment has trailing rail')
  assert.deepStrictEqual(result.trailingArtifactIds, ['art_t1', 'art_t2'])
})

function verifyMessageListArtifactHoistWiring(source) {
  assert.ok(
    /import\s*\{[^}]*uniqueArtifactIds[^}]*\}\s*from\s*['"]\.\.\/state\/sessionHistory['"]/.test(source),
    'MessageList imports uniqueArtifactIds from ../state/sessionHistory',
  )
  assert.ok(source.includes('hoistedArtifactIdsByAssistantId'), 'MessageList wires hoistedArtifactIdsByAssistantId')
  assert.ok(source.includes('trailingArtifactIds'), 'MessageList wires trailingArtifactIds')
  assert.ok(
    /const\s+hoistedIds\s*=\s*m\.role\s*===\s*'assistant'\s*\?\s*hoistedArtifactIdsByAssistantId\.get\(m\.id\)/.test(source),
    'assistant rows look up hoisted artifact ids by message id',
  )
  assert.ok(
    source.includes('uniqueArtifactIds([...hoistedIds, ...messageCardIds(m)])'),
    'hoisted ids merge with own card ids through uniqueArtifactIds',
  )
  assert.ok(
    /trailingArtifactIds\.length\s*>\s*0/.test(source),
    'trailing artifact ids render a card group when non-empty',
  )
}

test('#107 MessageList.tsx wires hoistedArtifactIdsByAssistantId and trailingArtifactIds with uniqueArtifactIds', () => {
  const source = fs.readFileSync(path.join(srcDir, 'chat', 'MessageList.tsx'), 'utf8')
  verifyMessageListArtifactHoistWiring(source)
})

test('#107 mutation guard: stripping hoisted/trailing wiring fails the MessageList source guard', () => {
  const source = fs.readFileSync(path.join(srcDir, 'chat', 'MessageList.tsx'), 'utf8')
  const strippedHoist = source
    .replace(/const hoistedIds =[\s\S]*?\n\s*const cardIds =[\s\S]*?\n/, 'const cardIds = messageCardIds(m)\n')
    .replace(/\{trailingArtifactIds\.length > 0 && \([\s\S]*?\)\}/, '')
  assert.doesNotThrow(() => verifyMessageListArtifactHoistWiring(source), 'real source passes the guard')
  assert.throws(
    () => verifyMessageListArtifactHoistWiring(strippedHoist),
    'stripped wiring must fail the guard',
  )
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
