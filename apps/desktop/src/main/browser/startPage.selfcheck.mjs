/**
 * Run: node apps/desktop/src/main/browser/startPage.selfcheck.mjs
 * Tests the startPage module functions.
 */

import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

// Mock navigator for browser-like environment
// In Node 24, globalThis.navigator may have only a getter, so we use Object.defineProperty
let originalNavigator = null
const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator') || Object.getOwnPropertyDescriptor(global, 'navigator')
if (originalDescriptor && !originalDescriptor.writable) {
  // Navigator is non-writable (Node 24), skip mocking
} else {
  originalNavigator = global.navigator
  global.navigator = { language: 'en-US' }
}

// Import the module - use dynamic import to handle ESM/CJS differences
let startPage
try {
  startPage = await import('./startPage.ts')
} catch (e) {
  // Try .js extension
  startPage = await import('./startPage.js')
}

function assert(cond, label) {
  if (!cond) {
    console.error('FAIL:', label)
    process.exit(1)
  }
  console.log('PASS:', label)
}

// ── Test normalizeSearchEngine ──
assert(startPage.normalizeSearchEngine(undefined) === 'bing', 'normalizeSearchEngine(undefined) → bing')
assert(startPage.normalizeSearchEngine(null) === 'bing', 'normalizeSearchEngine(null) → bing')
assert(startPage.normalizeSearchEngine('bing') === 'bing', 'normalizeSearchEngine("bing") → bing')
assert(startPage.normalizeSearchEngine('BING') === 'bing', 'normalizeSearchEngine("BING") → bing')
assert(startPage.normalizeSearchEngine('duckduckgo') === 'duckduckgo', 'normalizeSearchEngine("duckduckgo") → duckduckgo')
assert(startPage.normalizeSearchEngine('google') === 'google', 'normalizeSearchEngine("google") → google')
assert(startPage.normalizeSearchEngine('invalid') === 'bing', 'normalizeSearchEngine("invalid") → bing (default)')

// ── Test SEARCH_ENGINES metadata ──
assert('bing' in startPage.SEARCH_ENGINES, 'SEARCH_ENGINES has bing')
assert('duckduckgo' in startPage.SEARCH_ENGINES, 'SEARCH_ENGINES has duckduckgo')
assert('google' in startPage.SEARCH_ENGINES, 'SEARCH_ENGINES has google')
assert(startPage.SEARCH_ENGINES.bing.label === 'Bing', 'bing label is Bing')
assert(startPage.SEARCH_ENGINES.duckduckgo.label === 'DuckDuckGo', 'duckduckgo label is DuckDuckGo')
assert(startPage.SEARCH_ENGINES.google.label === 'Google', 'google label is Google')

// ── Test buildSearchUrl ──
const bingUrl = startPage.buildSearchUrl('hello world', 'bing')
assert(bingUrl.includes('https://www.bing.com/search?q=hello%20world'), 'buildSearchUrl with bing')
const ddgUrl = startPage.buildSearchUrl('weather', 'duckduckgo')
assert(ddgUrl.includes('https://duckduckgo.com/?q=weather'), 'buildSearchUrl with duckduckgo')
const googleUrl = startPage.buildSearchUrl('test', 'google')
assert(googleUrl.includes('https://www.google.com/search?q=test'), 'buildSearchUrl with google')

// ── Test sanitizeBrowserUserAgent ──
const rawUa = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.7977.54 Safari/537.36 Fatiao/3.5.1 Electron/44.0.0'
const sanitized = startPage.sanitizeBrowserUserAgent(rawUa)
assert(!sanitized.includes('Fatiao/'), 'sanitize removes Fatiao/')
assert(!sanitized.includes('Electron/'), 'sanitize removes Electron/')
assert(sanitized.includes('Chrome/152.0.7977.54'), 'sanitize keeps Chrome/')
assert(sanitized.includes('Safari/537.36'), 'sanitize keeps Safari/')
assert(!/\s{2,}/.test(sanitized), 'sanitize normalizes spaces')

// ── Test renderStartPageHtml ──
const html = startPage.renderStartPageHtml()
assert(html.includes('<!DOCTYPE html>'), 'renderStartPageHtml returns valid HTML5')
assert(html.includes('DuckDuckGo'), 'HTML contains DuckDuckGo pill')
assert(html.includes('Bing'), 'HTML contains Bing pill')
assert(html.includes('Google'), 'HTML contains Google pill')
assert(html.includes('localStorage'), 'HTML uses localStorage')
assert(html.includes('#engine='), 'HTML handles #engine= hash')
assert(!html.includes('<script src="http'), 'HTML has no external HTTP scripts')
assert(!html.includes('<link href="http'), 'HTML has no external HTTP links')
assert(html.includes('<title>New Tab</title>'), 'HTML has correct title')

// ── Syntax assertion: verify inline script is valid JS ──
const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/)
if (!scriptMatch) {
  console.error('FAIL: Could not extract inline script from rendered HTML')
  process.exit(1)
}
const scriptBody = scriptMatch[1]
try {
  new Function(scriptBody)
} catch (e) {
  console.error('FAIL: Inline script body throws when evaluated:', e.message)
  process.exit(1)
}
assert(true, 'Inline script syntax is valid (new Function does not throw)')

// ── Test ensureStartPageFile and isStartPageUrl / extractEngineFromStartPageUrl ──
const testDir = mkdtempSync(join(tmpdir(), 'fatiao-startpage-test-'))
try {
  const filePath = startPage.ensureStartPageFile(testDir)
  assert(filePath.startsWith('file://'), 'ensureStartPageFile returns file:// URL')
  
  // Check file exists
  const parsedPath = filePath.substring(7) // Remove file://
  const content = readFileSync(parsedPath, 'utf8')
  assert(content.length > 0, 'start.html was written')
  assert(content.includes('DuckDuckGo'), 'Written file contains DuckDuckGo')
  
  // Test isStartPageUrl
  assert(startPage.isStartPageUrl(filePath) === true, 'isStartPageUrl(true case)')
  assert(startPage.isStartPageUrl('https://example.com') === false, 'isStartPageUrl(false: https)')
  assert(startPage.isStartPageUrl(null) === false, 'isStartPageUrl(null)')
  assert(startPage.isStartPageUrl(undefined) === false, 'isStartPageUrl(undefined)')
  
  // Test extractEngineFromStartPageUrl without engine
  assert(startPage.extractEngineFromStartPageUrl(filePath) === null, 'extractEngine without hash')
  
  // Test with engine hash
  const urlWithHash = filePath + '#engine=google'
  assert(startPage.extractEngineFromStartPageUrl(urlWithHash) === 'google', 'extractEngine with google')
  
  const urlWithBing = filePath + '#engine=bing'
  assert(startPage.extractEngineFromStartPageUrl(urlWithBing) === 'bing', 'extractEngine with bing')
  
  const urlWithDdg = filePath + '#engine=duckduckgo'
  assert(startPage.extractEngineFromStartPageUrl(urlWithDdg) === 'duckduckgo', 'extractEngine with duckduckgo')
  
  const urlWithInvalid = filePath + '#engine=invalid'
  assert(startPage.extractEngineFromStartPageUrl(urlWithInvalid) === null, 'extractEngine invalid → null')
  
} finally {
  // Cleanup
  try {
    rmSync(testDir, { recursive: true, force: true })
  } catch {
    // ignore
  }
}

// Restore navigator
if (originalNavigator) {
  global.navigator = originalNavigator
} else {
  delete global.navigator
}

console.log('\nstartPage.selfcheck: all passed')
