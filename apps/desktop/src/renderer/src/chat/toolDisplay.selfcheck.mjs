/** toolDisplay.ts selfcheck — humanizer, duration formatter, error snippet helpers.
 * Run: node --import tsx apps/desktop/src/renderer/src/chat/toolDisplay.selfcheck.mjs
 */
import assert from 'node:assert/strict'
import { humanizeToolCall, formatToolDuration, shouldShowLiveToolTimer, extractToolErrorSnippet } from './toolDisplay.js'

let passed = 0
let failed = 0

function test(name, fn) {
  try {
    fn()
    passed++
  } catch (e) {
    failed++
    console.error(`FAIL: ${name}`)
    console.error(e)
  }
}

// Mock t function that returns the key itself (for testing mapping)
function makeT(locale) {
  const map = {
    'toolRow.action.readFile': '读取文件',
    'toolRow.action.writeFile': '写入文件',
    'toolRow.action.editFile': '编辑文件',
    'toolRow.action.runCommand': '运行命令',
    'toolRow.action.searchCode': '搜索代码',
    'toolRow.action.webSearch': '网页搜索',
    'toolRow.action.fetchWeb': '抓取网页',
    'toolRow.action.delegateBot': '委派 Bot',
    'toolRow.action.memory': '查询记忆'
  }
  return (key) => map[key] || key
}

// Built-in tools
test('humanizeToolCall: read', () => {
  const result = humanizeToolCall('read_file', { path: '/home/user/file.txt' }, 'zh', makeT('zh'))
  assert.strictEqual(result.verb, '读取文件')
  assert.strictEqual(result.target, 'file.txt')
  assert.strictEqual(result.rawName, 'read_file')
  assert.strictEqual(result.mapped, true)
})

test('humanizeToolCall: write', () => {
  const result = humanizeToolCall('write', { path: '/tmp/out.md' }, 'zh', makeT('zh'))
  assert.strictEqual(result.verb, '写入文件')
  assert.strictEqual(result.target, 'out.md')
  assert.strictEqual(result.mapped, true)
})

test('humanizeToolCall: edit', () => {
  const result = humanizeToolCall('edit_file', { path: 'src/main.ts' }, 'zh', makeT('zh'))
  assert.strictEqual(result.verb, '编辑文件')
  assert.strictEqual(result.mapped, true)
})

test('humanizeToolCall: bash', () => {
  const result = humanizeToolCall('bash', { command: 'npm run build && npm test' }, 'zh', makeT('zh'))
  assert.strictEqual(result.verb, '运行命令')
  assert.ok(result.target.startsWith('npm run build'))
  assert.strictEqual(result.mapped, true)
})

test('humanizeToolCall: grep', () => {
  const result = humanizeToolCall('grep', { query: 'TODO comment', pattern: '*.ts' }, 'zh', makeT('zh'))
  assert.strictEqual(result.verb, '搜索代码')
  assert.ok(result.target.includes('TODO'))
  assert.strictEqual(result.mapped, true)
})

test('humanizeToolCall: web_search', () => {
  const result = humanizeToolCall('web_search', { q: 'React hooks tutorial' }, 'zh', makeT('zh'))
  assert.strictEqual(result.verb, '网页搜索')
  assert.ok(result.target.includes('React'))
  assert.strictEqual(result.mapped, true)
})

test('humanizeToolCall: web_fetch', () => {
  const result = humanizeToolCall('web_fetch', { url: 'https://example.com/docs' }, 'zh', makeT('zh'))
  assert.strictEqual(result.verb, '抓取网页')
  assert.ok(result.target.includes('example.com'))
  assert.strictEqual(result.mapped, true)
})

test('humanizeToolCall: a2a.send', () => {
  const result = humanizeToolCall('a2a.send', { botId: '@data-bot', targetBot: '@assistant' }, 'zh', makeT('zh'))
  assert.strictEqual(result.verb, '委派 Bot')
  assert.ok(result.target.includes('@data-bot'))
  assert.strictEqual(result.mapped, true)
})

test('humanizeToolCall: a2a.send prefers targetBotId and resolves the bot display name', () => {
  const resolveBotName = (id) => (id === 'bot_researcher' ? 'Researcher' : undefined)
  const result = humanizeToolCall(
    'a2a.send',
    { targetBotId: 'bot_researcher', botId: 'bot_other', message: 'hi' },
    'zh',
    makeT('zh'),
    { resolveBotName },
  )
  assert.strictEqual(result.verb, '委派 Bot')
  assert.strictEqual(result.target, 'Researcher')
  assert.strictEqual(result.mapped, true)
})

test('humanizeToolCall: a2a_send strips @ before resolving, falls back to raw id, then @bot', () => {
  const resolveBotName = (id) => (id === 'Researcher' ? 'Researcher' : undefined)
  const resolved = humanizeToolCall('a2a_send', { targetBotId: '@Researcher' }, 'zh', makeT('zh'), { resolveBotName })
  assert.strictEqual(resolved.target, 'Researcher')

  const rawFallback = humanizeToolCall(
    'a2a.send',
    { targetBotId: 'bot_unknown' },
    'zh',
    makeT('zh'),
    { resolveBotName },
  )
  assert.strictEqual(rawFallback.target, 'bot_unknown')

  const emptyFallback = humanizeToolCall(
    'a2a.send',
    { targetBotId: '   ', botId: '', targetBot: '', bot: '' },
    'zh',
    makeT('zh'),
    { resolveBotName },
  )
  assert.strictEqual(emptyFallback.target, '@bot')
})

test('humanizeToolCall: memory', () => {
  const result = humanizeToolCall('memory_query', { query: 'user preferences', key: 'prefs_123' }, 'zh', makeT('zh'))
  assert.strictEqual(result.verb, '查询记忆')
  assert.ok(result.target.includes('user preferences'))
  assert.strictEqual(result.mapped, true)
})

test('humanizeToolCall: plugin tool', () => {
  const result = humanizeToolCall('plugin.custom.doSomething', { param: 'value' }, 'en', makeT('en'))
  assert.strictEqual(result.verb, 'plugin.custom.doSomething')
  assert.strictEqual(result.target, 'value')
  assert.strictEqual(result.mapped, false)
})

test('humanizeToolCall: unknown fallback', () => {
  const result = humanizeToolCall('unknown.tool', { foo: 'bar' }, 'zh', makeT('zh'))
  assert.strictEqual(result.verb, 'unknown.tool')
  assert.strictEqual(result.target, 'bar')
  assert.strictEqual(result.mapped, false)
})

// Duration formatting
test('formatToolDuration: <1s', () => {
  assert.strictEqual(formatToolDuration(500), '500ms')
  assert.strictEqual(formatToolDuration(1), '1ms')
  assert.strictEqual(formatToolDuration(999), '999ms')
})

test('formatToolDuration: 1-60s', () => {
  assert.strictEqual(formatToolDuration(1000), '1.0s')
  assert.strictEqual(formatToolDuration(5500), '5.5s')
  assert.strictEqual(formatToolDuration(59999), '60.0s')
})

test('formatToolDuration: >1m', () => {
  assert.strictEqual(formatToolDuration(60000), '1m 0s')
  assert.strictEqual(formatToolDuration(125000), '2m 5s')
  assert.strictEqual(formatToolDuration(180000), '3m 0s')
})

// Live timer visibility
test('shouldShowLiveToolTimer: below threshold', () => {
  assert.strictEqual(shouldShowLiveToolTimer(500), false)
  assert.strictEqual(shouldShowLiveToolTimer(999), false)
})

test('shouldShowLiveToolTimer: at threshold', () => {
  assert.strictEqual(shouldShowLiveToolTimer(1000), true)
  assert.strictEqual(shouldShowLiveToolTimer(1500), true)
})

// Error snippet extraction
test('extractToolErrorSnippet: plain error', () => {
  const result = extractToolErrorSnippet('TypeError: Cannot read property of undefined')
  assert.ok(result !== null)
  assert.ok(result.includes('Cannot read'))
})

test('extractToolErrorSnippet: with prefix', () => {
  const result = extractToolErrorSnippet('Error: Connection refused')
  assert.strictEqual(result, 'Connection refused')
})

test('extractToolErrorSnippet: multiline', () => {
  const result = extractToolErrorSnippet('Failed to process\nSecond line here\nThird line')
  assert.ok(result.includes('Failed to process'))
})

test('extractToolErrorSnippet: empty', () => {
  assert.strictEqual(extractToolErrorSnippet(''), null)
  assert.strictEqual(extractToolErrorSnippet(undefined), null)
})

test('extractToolErrorSnippet: fallback to toolValue', () => {
  const result = extractToolErrorSnippet(undefined, 'Tool-level error message')
  assert.strictEqual(result, 'Tool-level error message')
})

// Source checks on StreamRows.tsx and App.css
const fs = await import('fs')
const streamRowsPath = new URL('./StreamRows.tsx', import.meta.url).pathname
const appCssPath = new URL('../App.css', import.meta.url).pathname

const streamRowsContent = fs.readFileSync(streamRowsPath, 'utf8')
const appCssContent = fs.readFileSync(appCssPath, 'utf8')

test('StreamRows imports toolDisplay functions', () => {
  assert.ok(streamRowsContent.includes("import { humanizeToolCall, formatToolDuration, shouldShowLiveToolTimer, extractToolErrorSnippet } from './toolDisplay'"))
})

test('StreamRows uses humanizeToolCall with optional resolveBotName', () => {
  assert.ok(streamRowsContent.includes('humanizeToolCall('))
  assert.ok(streamRowsContent.includes('resolveBotName ? { resolveBotName } : undefined'))
})

test('StreamRows uses formatToolDuration', () => {
  assert.ok(streamRowsContent.includes('formatToolDuration(elapsedMs)') || streamRowsContent.includes('formatToolDuration(message.durationMs)'))
})

test('StreamRows uses toolStartedAt fallback', () => {
  assert.ok(streamRowsContent.includes('toolStartedAt') || streamRowsContent.includes('createdAt'), 'StreamRows must use toolStartedAt or createdAt for timer')
})

test('StreamRows uses setCopiedKey(args)', () => {
  assert.ok(streamRowsContent.includes("setCopiedKey('args')"), 'StreamRows must call setCopiedKey with args')
})

test('StreamRows sets toolRow.copied', () => {
  assert.ok(streamRowsContent.includes('toolRow.copied'), 'StreamRows must set toolRow.copied')
})

test('App.css has ft-tool-row-summary--error styles with var(--ft-danger)', () => {
  assert.ok(appCssContent.includes('.ft-tool-row-summary--error'))
  const errorMatch = appCssContent.match(/\.ft-tool-row-summary--error\s*\{[^}]+\}/s)
  assert.ok(errorMatch, '.ft-tool-row-summary--error class found')
  assert.ok(errorMatch[0].includes('var(--ft-danger)'), '.ft-tool-row-summary--error must use var(--ft-danger)')
})

test('App.css has ft-tool-row-name--human after ft-tool-row-name', () => {
  const nameIndex = appCssContent.indexOf('.ft-tool-row-name {')
  const humanIndex = appCssContent.indexOf('.ft-tool-row-name.ft-tool-row-name--human')
  assert.ok(nameIndex !== -1, '.ft-tool-row-name class found')
  assert.ok(humanIndex !== -1, '.ft-tool-row-name.ft-tool-row-name--human compound selector found')
  assert.ok(humanIndex > nameIndex, '.ft-tool-row-name.ft-tool-row-name--human must come after .ft-tool-row-name')
})

test('App.css has ft-tool-row-duration styles', () => {
  assert.ok(appCssContent.includes('.ft-tool-row-duration'))
  assert.ok(appCssContent.includes('font-variant-numeric: tabular-nums'))
})

test('App.css has ft-tool-row-copy-btn styles', () => {
  assert.ok(appCssContent.includes('.ft-tool-row-copy-btn'))
})

test('App.css has ft-tool-row-summary--error styles with var(--ft-danger)', () => {
  assert.ok(appCssContent.includes('.ft-tool-row-summary--error'))
  const errorMatch = appCssContent.match(/\.ft-tool-row-summary--error\s*\{[^}]+\}/s)
  assert.ok(errorMatch, '.ft-tool-row-summary--error class found')
  assert.ok(errorMatch[0].includes('var(--ft-danger)'), '.ft-tool-row-summary--error must use var(--ft-danger)')
})

test('App.css has ft-tool-row-detail-head styles', () => {
  assert.ok(appCssContent.includes('.ft-tool-row-detail-head'))
})

test('App.css has ft-tool-row-raw-name styles', () => {
  assert.ok(appCssContent.includes('.ft-tool-row-raw-name'))
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
