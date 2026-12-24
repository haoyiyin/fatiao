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

console.log(`\nbots/botMemoryPanel.selfcheck: ${passed} passed, ${failed} failed`)
if (failed) process.exit(1)
