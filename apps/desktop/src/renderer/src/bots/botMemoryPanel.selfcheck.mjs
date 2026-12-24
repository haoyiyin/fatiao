// why: moved the Bot Config Memory tab into a dedicated host-IPC panel.
// This gate pins the #266 invariant (host IPC only, no plugin slug names), the
// bot-scoped stale-load guard / onChanged subscription, zero inline control
// SVGs, the accessible tabpanel shape, and 9-locale i18n parity for every key
// the panel and toolDisplay use.
// run: node --import tsx apps/desktop/src/renderer/src/bots/botMemoryPanel.selfcheck.mjs
// negative control (must exit 1):
//   FATIAO_BOTMEMORY_MUT=inline-svg   injects an inline control SVG into the panel
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const rendererRoot = join(here, '..')
const read = (...parts) => readFileSync(join(rendererRoot, ...parts), 'utf8')
const MUT = process.env.FATIAO_BOTMEMORY_MUT ?? ''

const viewSrc = read('bots', 'BotConfigView.tsx')
let panelSrc = read('bots', 'BotMemoryPanel.tsx')
const toolDisplaySrc = read('chat', 'toolDisplay.ts')
const i18nSrc = read('i18n', 'i18n.ts')
const appCss = readFileSync(join(rendererRoot, 'App.css'), 'utf8')

if (MUT === 'inline-svg') {
  panelSrc += '\nconst __mutSvg = <svg viewBox="0 0 1 1" />\n'
}
if (MUT === 'plugin-slug') {
  panelSrc += "\nconst __mutSlug = { slug: 'memory' }\n"
}
if (MUT === 'drop-i18n') {
  panelSrc += "\nconst __mutKey = t(locale, 'bot.memory.__missing_mutation_key')\n"
}

let passed = 0
let failed = 0
function check(name, fn) {
  try {
    fn()
    passed++
    console.log(`PASS  ${name}`)
  } catch (err) {
    failed++
    console.log(`FAIL  ${name}: ${err instanceof Error ? err.message : String(err)}`)
  }
}

check('BotConfigView imports and mounts BotMemoryPanel keyed by botId', () => {
  assert.match(viewSrc, /import\s*\{\s*BotMemoryPanel\s*\}\s*from\s*'\.\/BotMemoryPanel'/)
  assert.match(viewSrc, /<BotMemoryPanel\b[^>]*\bkey=\{botId\}[^>]*\bbotId=\{botId\}/)
})

check('BotMemoryPanel uses only bots host IPC (no plugin slug calls)', () => {
  const required = [
    ['memoryList', /window\.api\.bots\s*\.memoryList\(botId\)/],
    ['memoryAdd', /window\.api\.bots\.memoryAdd\(botId,\s*content,\s*addTarget\)/],
    ['memoryUpdate', /window\.api\.bots\.memoryUpdate\(/],
    ['memoryRemove', /window\.api\.bots\.memoryRemove\(botId,\s*row\.target,\s*row\.content\)/],
    ['factsList', /window\.api\.bots\s*\.factsList\(botId,\s*opts\)/],
    ['factsAdd', /window\.api\.bots\.factsAdd\(botId,\s*input\)/],
    ['factsUpdate', /window\.api\.bots\.factsUpdate\(/],
    ['factsForget', /window\.api\.bots\.factsForget\(botId,\s*fact\.id\)/],
    ['factsHistory', /window\.api\.bots\s*\.factsHistory\(botId,\s*fact\.id\)/],
    ['memoryConsolidationStatus', /window\.api\.bots\.memoryConsolidationStatus\(botId\)/],
    ['memoryConsolidationRun', /window\.api\.bots\.memoryConsolidationRun\(botId\)/],
    ['memorySuggestionResolve', /window\.api\.bots\.memorySuggestionResolve\(botId,\s*id,\s*decision\)/],
  ]
  for (const [name, re] of required) assert.match(panelSrc, re, `missing host IPC ${name}`)
  assert.doesNotMatch(panelSrc, /pluginsCall/)
  assert.doesNotMatch(panelSrc, /slug:\s*'(?:memory|automation)'/)
  assert.doesNotMatch(panelSrc, /plugin\.memory\.|plugin\.automation\./)
})

check('BotMemoryPanel has zero hand-authored inline <svg> elements', () => {
  assert.doesNotMatch(panelSrc, /<svg\b/i, 'inline <svg> control found')
})

check('Memory panel keeps the accessible tabpanel contract', () => {
  assert.match(panelSrc, /role="tabpanel"/)
  assert.match(panelSrc, /id="ft-bot-panel-memory"/)
  assert.match(panelSrc, /aria-labelledby="ft-bot-tab-memory"/)
})

check('BotMemoryPanel is bot-scoped: stale-load guard + memory-only onChanged', () => {
  assert.match(panelSrc, /const seqRef = useRef\(0\)/)
  assert.match(panelSrc, /const aliveRef = useRef\(true\)/)
  assert.match(panelSrc, /if \(!aliveRef\.current \|\| seq !== seqRef\.current\) return/)
  assert.match(panelSrc, /window\.api\.bots\.onChanged\(/)
  assert.match(panelSrc, /payload\.kind !== 'memory'/)
  assert.match(panelSrc, /payload\.botId !== botId/)
  // Cleanup invalidates in-flight work on bot switch / unmount.
  assert.match(panelSrc, /aliveRef\.current = false[\s\S]*?seqRef\.current\+\+/)
})

check('memory target tag uses readable text token, never accent-text', () => {
  const match = appCss.match(/\.ft-bot-memory-target-tag--memory\s*\{([^}]*)\}/)
  assert.ok(match, 'missing .ft-bot-memory-target-tag--memory rule')
  assert.match(match[1], /color:\s*var\(--ft-text\)/, 'memory tag must use var(--ft-text)')
  assert.doesNotMatch(match[1], /--ft-accent-text/, 'memory tag must not use var(--ft-accent-text)')
})

check('run summary uses localized formatRunSummary and runStats key everywhere', () => {
  assert.match(panelSrc, /function\s+formatRunSummary\s*\(/)
  assert.match(panelSrc, /formatRunSummary\(locale,\s*status\.lastRun\)/)
  assert.match(panelSrc, /formatRunSummary\(locale,\s*run\)/)
  assert.match(panelSrc, /'bot\.memory\.log\.runStats'/)
  const hits = i18nSrc.split("'bot.memory.log.runStats'").length - 1
  assert.ok(hits >= 3, `runStats expected union + zh + en, found ${hits}`)
  for (const code of ['ar', 'es', 'ja', 'ko', 'ru', 'vi', 'zh-hant']) {
    const dict = JSON.parse(read('i18n', 'locales', `${code}.json`))
    assert.ok(typeof dict['bot.memory.log.runStats'] === 'string' && dict['bot.memory.log.runStats'].length > 0, `${code} missing bot.memory.log.runStats`)
  }
})

const DYNAMIC_KEYS = [
  'bot.memory.target.user', 'bot.memory.target.memory', 'bot.memory.target.failure',
  'bot.memory.facts.status.active', 'bot.memory.facts.status.ended', 'bot.memory.facts.status.merged',
  'bot.memory.facts.category.all', 'bot.memory.facts.category.user_pref', 'bot.memory.facts.category.project',
  'bot.memory.facts.category.tool', 'bot.memory.facts.category.general',
  'bot.memory.facts.origin.said', 'bot.memory.facts.origin.confirmed',
  'bot.memory.facts.origin.inferred', 'bot.memory.facts.origin.unknown',
  'bot.memory.suggestion.kind.confirm_inferred', 'bot.memory.suggestion.kind.resolve_conflict',
  'bot.memory.suggestion.kind.merge_duplicate', 'bot.memory.suggestion.kind.prune_stale',
  'bot.memory.suggestion.kind.memory_pressure',
  'bot.memory.log.trigger.manual', 'bot.memory.log.trigger.scheduled', 'bot.memory.log.trigger.catchup',
  'bot.memory.log.status.ok', 'bot.memory.log.status.noop', 'bot.memory.log.status.error',
]

const usedKeys = new Set(DYNAMIC_KEYS)
for (const src of [panelSrc, toolDisplaySrc]) {
  for (const m of src.matchAll(/'(bot\.memory\.[A-Za-z0-9_.]+)'/g)) usedKeys.add(m[1])
  for (const m of src.matchAll(/'(toolRow\.action\.fact[A-Za-z]+)'/g)) usedKeys.add(m[1])
}
assert.ok(usedKeys.size > 40, `expected many memory keys, found ${usedKeys.size}`)

check('every used key exists in MessageKey union, zh and en', () => {
  for (const key of usedKeys) {
    assert.ok(i18nSrc.includes(`| '${key}'`), `union missing ${key}`)
    const hits = i18nSrc.split(`'${key}'`).length - 1
    assert.ok(hits >= 3, `${key}: expected union + zh + en, found ${hits}`)
  }
})

check('all 7 shipped locale packs translate every used key', () => {
  for (const code of ['ar', 'es', 'ja', 'ko', 'ru', 'vi', 'zh-hant']) {
    const dict = JSON.parse(read('i18n', 'locales', `${code}.json`))
    for (const key of usedKeys) {
      assert.ok(typeof dict[key] === 'string' && dict[key].length > 0, `${code} missing ${key}`)
    }
  }
})

const { humanizeToolCall } = await import('../chat/toolDisplay.ts')

check('toolDisplay maps fact_store / fact_feedback to localized verbs + preview', () => {
  const tr = (key) => key
  const store = humanizeToolCall('fact_store', { query: 'favorite color' }, 'zh', tr)
  assert.equal(store.verb, 'toolRow.action.factStore')
  assert.equal(store.target, 'favorite color')
  assert.equal(store.mapped, true)
  const feedback = humanizeToolCall('fact_feedback', { entity: 'projectA', action: 'confirm' }, 'zh', tr)
  assert.equal(feedback.verb, 'toolRow.action.factFeedback')
  assert.equal(feedback.target, 'projectA')
  assert.equal(feedback.mapped, true)
})


check('all memory status toasts share a key + compact class (replace in place)', () => {
  const calls = [...panelSrc.matchAll(/message\.(?:success|error)\(/g)]
  assert.ok(calls.length >= 2, 'expected the keyed toast helper calls')
  const keyed = /message\.(?:success|error)\(\s*\{\s*key:\s*MEMORY_TOAST_KEY,\s*content,\s*className:\s*'ft-bot-memory-toast'\s*\}\)/g
  assert.equal([...panelSrc.matchAll(keyed)].length, calls.length, 'every message.success/error must pass MEMORY_TOAST_KEY + ft-bot-memory-toast')
  assert.match(panelSrc, /const MEMORY_TOAST_KEY = ['"]bot-memory-status['"]/)
  assert.match(panelSrc, /notifySuccess\(/)
  assert.match(panelSrc, /notifyError\(/)
  const cssNoComments = appCss.replace(/\/\*[\s\S]*?\*\//g, '')
  const toast = /\.ft-bot-memory-toast\s+\.ant-message-notice-content\s*\{([^}]*)\}/.exec(cssNoComments)
  assert.ok(toast, 'missing compact .ft-bot-memory-toast rule')
  assert.match(toast[1], /padding:\s*4px 12px;/)
  assert.match(toast[1], /font-size:\s*12px;/)
  assert.match(toast[1], /line-height:\s*1\.35;/)
})

check('secondary memory metadata is not antd secondary and meets 4.5:1 contrast', () => {
  const cssNoComments = appCss.replace(/\/\*[\s\S]*?\*\//g, '')
  const metaClasses = ['ft-bot-memory-lastrun', 'ft-bot-memory-lastsummary', 'ft-bot-memory-log-summary']
  for (const cls of metaClasses) {
    const tag = new RegExp(`<Text\\b[^>]*className="${cls}"[^>]*>`).exec(panelSrc)
    assert.ok(tag, `${cls} must render as a Text element`)
    assert.doesNotMatch(tag[0], /\btype="secondary"/, `${cls} must not use Ant Design type="secondary"`)
    const rule = new RegExp(`\\.ft-bot-memory\\s+\\.${cls}[^{]*\\{[^}]*color:\\s*var\\(--ft-text-meta\\)`).exec(cssNoComments)
    assert.ok(rule, `${cls} must be styled with var(--ft-text-meta)`)
    assert.ok(cssNoComments.includes(`.ft-bot-memory .${cls}.ant-typography`), `${cls} needs an .ant-typography qualified selector`)
  }
  const dark = /:root\s*,\s*\[data-theme="dark"\]\s*\{([\s\S]*?)\n\}/.exec(cssNoComments)?.[1] ?? ''
  const light = /\[data-theme="light"\]\s*\{([\s\S]*?)\n\}/.exec(cssNoComments)?.[1] ?? ''
  const darkAlpha = /--ft-text-meta:\s*rgba\(\s*255,\s*255,\s*255,\s*([\d.]+)\s*\)/.exec(dark)
  const lightAlpha = /--ft-text-meta:\s*rgba\(\s*0,\s*0,\s*0,\s*([\d.]+)\s*\)/.exec(light)
  assert.ok(darkAlpha, 'dark theme must declare --ft-text-meta as white rgba')
  assert.ok(lightAlpha, 'light theme must declare --ft-text-meta as black rgba')
  assert.ok(Number(darkAlpha[1]) >= 0.65, `dark --ft-text-meta alpha ${darkAlpha[1]} < 0.65`)
  assert.ok(Number(lightAlpha[1]) >= 0.65, `light --ft-text-meta alpha ${lightAlpha[1]} < 0.65`)
})

check('destructive fact action button uses readable danger token in dark and light', () => {
  const cssNoComments = appCss.replace(/\/\*[\s\S]*?\*\//g, '')
  assert.match(panelSrc, /<Button danger type="text" size="small" className="ft-bot-memory-fact-forget" icon=\{<DeleteOutlined \/>\}>/)
  const start = cssNoComments.indexOf('.ft-bot-memory-fact-actions .ant-btn-dangerous')
  assert.ok(start >= 0, 'missing destructive fact action CSS rule')
  const block = cssNoComments.slice(start, start + 1400)
  assert.match(block, /\.ant-btn-text/)
  assert.match(block, /\.ant-btn-variant-text/)
  assert.match(block, /color:\s*var\(--ft-danger-text\)/)
  assert.match(block, /:not\(:disabled\):hover/)
  assert.match(block, /:not\(:disabled\):focus-visible/)
  assert.match(block, /background:\s*var\(--ft-danger-bg\)/)
})

console.log(`\nbots/botMemoryPanel.selfcheck: ${passed} passed, ${failed} failed`)
if (failed) process.exit(1)
