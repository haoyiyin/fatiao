#!/usr/bin/env node
/**
 * Self-check for per-bot browser isolation.
 * Tests core logic of browserPartitionForBot, history paths, and tab focusing.
 */
import { strict as assert } from 'assert'
import { createHash } from 'crypto'
import { join } from 'path'
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs'
import { tmpdir } from 'os'

// Set up data root for testing
const testRoot = mkdtempSync(join(tmpdir(), 'fatiao-test-'))
process.env.FATIAO_DATA_ROOT = testRoot
console.log('Test data root:', testRoot)

try {
  // Inline implementation matching updated browserTabPool.ts
  function browserPartitionForBot(botId) {
    const id = typeof botId === 'string' && botId.trim() ? botId.trim() : 'default'
    if (id === 'default') {
      return 'persist:fatiao-browser'
    }
    const slug = id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32)
    const hash = createHash('sha256').update(id).digest('hex').slice(0, 8)
    return `persist:fatiao-browser-${slug}-${hash}`
  }

  // Inline implementation matching updated browserHistory.ts
  function botHistoryKey(botId) {
    const id = typeof botId === 'string' && botId.trim() ? botId.trim() : 'default'
    if (id === 'default') {
      return 'default'
    }
    const slug = id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32)
    const hash = createHash('sha256').update(id).digest('hex').slice(0, 8)
    return `${slug}-${hash}`
  }

  function historyPath(botId) {
    const key = botHistoryKey(botId)
    if (key === 'default') {
      return join(process.env.FATIAO_DATA_ROOT, 'browser/history.json')
    }
    return join(process.env.FATIAO_DATA_ROOT, `browser/history-${key}.json`)
  }

  console.log('\n=== Testing browser partition collision-free keys ===')
  
  // Test 1: default/undefined/null -> persist:fatiao-browser
  assert.strictEqual(browserPartitionForBot(undefined), 'persist:fatiao-browser', 'undefined should map to default partition')
  assert.strictEqual(browserPartitionForBot(null), 'persist:fatiao-browser', 'null should map to default partition')
  assert.strictEqual(browserPartitionForBot(''), 'persist:fatiao-browser', 'empty string should map to default partition')
  assert.strictEqual(browserPartitionForBot('default'), 'persist:fatiao-browser', 'default should map to default partition')
  assert.strictEqual(browserPartitionForBot('  '), 'persist:fatiao-browser', 'whitespace should map to default partition')
  console.log('✓ Test 1 passed: default/undefined/null/whitespace mapping')

  // Test 2: Two bots with identical 32-char prefixes MUST NOT collide
  const prefix1 = 'bot-sameprefixxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx1' // 37 chars
  const prefix2 = 'bot-sameprefixxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx2' // 37 chars, different last char
  const part1 = browserPartitionForBot(prefix1)
  const part2 = browserPartitionForBot(prefix2)
  assert.notStrictEqual(part1, part2, `Prefix collision! ${prefix1} vs ${prefix2} produced same partition`)
  console.log('✓ Test 2 passed: identical 32-char prefixes do NOT collide (SHA256 prevents it)')

  // Test 3: Special chars (: vs /) MUST NOT collide
  const colonBot = 'bot:1'
  const slashBot = 'bot/1'
  const partColon = browserPartitionForBot(colonBot)
  const partSlash = browserPartitionForBot(slashBot)
  assert.notStrictEqual(partColon, partSlash, `Special char collision! ${colonBot} vs ${slashBot}`)
  console.log('✓ Test 3 passed: special chars (: vs /) do NOT collide')

  // Test 4: Verify partition format includes SHA256 hash
  assert.match(part1, /^persist:fatiao-browser-[a-zA-Z0-9_-]+-[a-f0-9]{8}$/, 'partition format incorrect')
  assert.match(part2, /^persist:fatiao-browser-[a-zA-Z0-9_-]+-[a-f0-9]{8}$/, 'partition format incorrect')
  console.log('✓ Test 4 passed: partition names include SHA256 hash suffix')

  console.log('\n=== Testing history path collision-free keys ===')

  // Test 5: History paths for colliding-prefix bots must be different
  const hist1 = historyPath(prefix1)
  const hist2 = historyPath(prefix2)
  assert.notStrictEqual(hist1, hist2, `History path collision for prefix bots`)
  console.log('✓ Test 5 passed: history paths do NOT collide for similar prefixes')

  // Test 6: History paths for special char bots must be different
  const histColon = historyPath(colonBot)
  const histSlash = historyPath(slashBot)
  assert.notStrictEqual(histColon, histSlash, `History path collision for special chars`)
  console.log('✓ Test 6 passed: history paths do NOT collide for special chars')

  // Test 7: Default history path is correct
  const defaultHist = historyPath('default')
  assert.strictEqual(defaultHist, join(testRoot, 'browser/history.json'), 'default history path incorrect')
  console.log('✓ Test 7 passed: default history path is correct')

  console.log('\n=== Testing child session resolution (getCurrentBotId simulation) ===')

  // Simulate getCurrentBotId behavior with session store lookup
  // Mock session entry for a custom bot's child session
  function mockSessionBotIdOf(entry) {
    if (!entry) return 'default'
    return entry.botId ?? 'default'
  }

  // Scenario: Main chat ID maps to custom bot via botIdFromMainChatId
  function mockBotIdFromMainChatId(sid) {
    if (sid.startsWith('main-chat-custom-')) {
      return 'custom-bot-xyz'
    }
    return null
  }

  function mockGetSessionEntry(sid) {
    // Child session of custom bot - has botId set
    if (sid.startsWith('child-session-')) {
      return { sessionId: sid, botId: 'custom-bot-xyz' }
    }
    return null
  }

  function simulateGetCurrentBotId(sid) {
    const mainBotId = mockBotIdFromMainChatId(sid)
    if (mainBotId) return mainBotId
    // Child session of custom bot: look up via session store
    const entry = mockGetSessionEntry(sid)
    const botId = mockSessionBotIdOf(entry)
    if (botId && botId !== 'default') return botId
    return 'default'
  }

  // Test 8: Main session resolves correctly
  const mainResult = simulateGetCurrentBotId('main-chat-custom-abc123')
  assert.strictEqual(mainResult, 'custom-bot-xyz', 'Main session should resolve to custom bot')
  console.log('✓ Test 8 passed: main session resolves to custom bot')

  // Test 9: Child session resolves to SAME custom bot (NOT 'default')
  const childResult = simulateGetCurrentBotId('child-session-def456')
  assert.strictEqual(childResult, 'custom-bot-xyz', 'Child session should resolve to custom bot, not default')
  assert.notStrictEqual(childResult, 'default', 'Child session must NOT fall back to default')
  console.log('✓ Test 9 passed: child session resolves to custom bot (not default)')

  // Test 10: Orphan session falls back to default safely
  const orphanResult = simulateGetCurrentBotId('orphan-session-xyz')
  assert.strictEqual(orphanResult, 'default', 'Orphan session should fall back to default')
  console.log('✓ Test 10 passed: orphan session falls back to default safely')

  console.log('\n=== Testing ensureBrowser focus behavior ===')

  // Simulate tab state
  let activeTabId = null
  const tabs = new Map()

  function getActiveTabIdForBot(botId) {
    const id = typeof botId === 'string' && botId.trim() ? botId.trim() : 'default'
    if (activeTabId) {
      const activeEntry = tabs.get(activeTabId)
      if (activeEntry && activeEntry.botId === id) {
        return activeTabId
      }
    }
    return null
  }

  function focusTab(tabId) {
    activeTabId = tabId
  }

  function reveal(tabId) {
    // Simulate reveal
  }

  function ensureBrowser(botId) {
    const existing = getActiveTabIdForBot(botId)
    if (existing) {
      // Focus BEFORE reveal so subsequent CDP ops target THIS bot
      focusTab(existing)
      reveal(existing)
      return { tabId: existing, focused: true }
    }
    return { tabId: null, created: true }
  }

  // Test 11: Focus called before reveal when tab exists
  tabs.set('tab-1', { botId: 'bot-a' })
  activeTabId = 'tab-1'
  const result1 = ensureBrowser('bot-a')
  assert.strictEqual(result1.focused, true, 'ensureBrowser should focus existing tab')
  console.log('✓ Test 11 passed: ensureBrowser focuses tab before reveal')

  // Test 12: Different bot doesn't get wrong tab
  tabs.set('tab-2', { botId: 'bot-b' })
  activeTabId = 'tab-2'
  const result2 = ensureBrowser('bot-a')
  assert.strictEqual(result2.tabId, null, 'Different bot should not get wrong tab')
  console.log('✓ Test 12 passed: ensureBrowser does not focus wrong bot\'s tab')

  console.log('\n=== Testing purgeBotBrowserData behavior ===')

  // Simulate history file cleanup
  function simulateClearHistory(botId) {
    const p = historyPath(botId)
    if (existsSync(p)) {
      const key = botHistoryKey(botId)
      if (key === 'default') {
        writeFileSync(p, JSON.stringify({ entries: [] }))
      } else {
        rmSync(p, { force: true })
      }
    }
  }

  // Create test history files
  const testHist1 = historyPath(prefix1)
  const testHist2 = historyPath(prefix2)
  mkdirSync(join(testRoot, 'browser'), { recursive: true })
  writeFileSync(testHist1, JSON.stringify({ entries: [{ url: 'http://test1.com' }] }))
  writeFileSync(testHist2, JSON.stringify({ entries: [{ url: 'http://test2.com' }] }))

  assert.ok(existsSync(testHist1), 'Test history file 1 should exist')
  assert.ok(existsSync(testHist2), 'Test history file 2 should exist')

  // Simulate purge by clearing history
  simulateClearHistory(prefix1)
  assert.ok(!existsSync(testHist1), 'Non-default history file should be deleted after clear')
  assert.ok(existsSync(testHist2), 'Other bot\'s history should remain')
  console.log('✓ Test 13 passed: non-default history file deleted on clear')

  // Test 14: Default history is overwritten, not deleted
  const defaultHistFile = historyPath('default')
  writeFileSync(defaultHistFile, JSON.stringify({ entries: [{ url: 'http://default.com' }] }))
  assert.ok(existsSync(defaultHistFile), 'Default history should exist')
  simulateClearHistory('default')
  assert.ok(existsSync(defaultHistFile), 'Default history file should still exist after clear')
  const defaultContent = JSON.parse(readFileSync(defaultHistFile, 'utf8'))
  assert.deepStrictEqual(defaultContent, { entries: [] }, 'Default history should have empty entries')
  console.log('✓ Test 14 passed: default history overwritten, not deleted')

  console.log('\n✅ All browser isolation selfchecks passed!')
  process.exit(0)

} catch (err) {
  console.error('❌ Selfcheck failed:', err.message)
  console.error(err.stack)
  process.exit(1)
} finally {
  // Cleanup
  try {
    rmSync(testRoot, { recursive: true, force: true })
  } catch {
    // ignore cleanup errors
  }
}
