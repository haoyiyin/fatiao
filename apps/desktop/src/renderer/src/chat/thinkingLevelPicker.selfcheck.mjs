#!/usr/bin/env node
/**
 * chat/thinkingLevelPicker.selfcheck.mjs
 *
 * Run:
 *   node apps/desktop/src/renderer/src/chat/thinkingLevelPicker.selfcheck.mjs
 *
 * Gate for issue #238, per-model thinking level (plus the #240 QA follow-up: the
 * labels must follow the renderer locale). The product rule: the level control
 * lives INSIDE each model row, on its right edge, shows the current level in the
 * renderer locale (zh 低/中/高/极致, en Low/Medium/High/Ultra), and a pick may only
 * change that row's own (providerId, modelId) entry.
 *
 *   1. PURE MODEL    frozen order, medium default, provider::model key,
 *                    garbage-tolerant read and revert, chosenLevelWrite
 *                    refusing non-levels and empty ids, the four menu items
 *                    (whose labels come from an injected resolver), and the
 *                    keyboard algebra fed a garbage `active` index.
 *   2. SOURCE GUARDS one control, in the row seat and never beside the model
 *                    picker; menuitemradio plus aria-checked; an accessible
 *                    name carrying the level; stopPropagation isolation; the
 *                    write addressing this row's identity only; a plain span
 *                    (never a dead button) when the bridge is absent; the
 *                    level menu never closing the model listbox; and every
 *                    painted level label coming from `t(locale, …)` rather than
 *                    the frozen Chinese table (#240 QA follow-up); and the scroll
 *                    handler of `.ft-model-picker-options` dismissing a detached
 *                    level menu WITHOUT closing the picker it lives in.
 *   3. MUTATIONS     every guard is fed a deliberately broken copy made by
 *                    mutate(), which asserts its needle exists and that the
 *                    text really changed, and the guard must report RED.
 *   4. LOCALES       the zh dict matches the frozen table, en does not, and both
 *                    level labels and the control name resolve in each dict.
 *
 * Guards run on comment-stripped text: prose may claim anything, only code counts.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { t } from '../i18n/i18n.ts'
import {
  DEFAULT_THINKING_LEVEL,
  THINKING_LEVEL_CONTROL_LABEL_KEY,
  THINKING_LEVEL_LABELS_ZH,
  THINKING_LEVEL_LABEL_KEY,
  THINKING_UI_LEVELS,
  chosenLevelWrite,
  currentThinkingLevelBridge,
  isThinkingUiLevel,
  levelMenuItems,
  levelMenuKey,
  normalizeThinkingLevels,
  parseThinkingLevelKey,
  resolveThinkingLevelBridge,
  restoreThinkingLevel,
  storedThinkingLevel,
  thinkingLevelKey,
  thinkingLevelWriteAccepted,
  withThinkingLevel,
} from './thinkingLevelPickerModel.ts'

const here = dirname(fileURLToPath(import.meta.url))
// apps/desktop/src/renderer/src/chat -> apps/desktop
const appDir = join(here, '..', '..', '..', '..')
const resourcesDir = join(appDir, 'resources', 'plugins')
const read = (name) => readFileSync(join(here, name), 'utf8')

const pickerSrc = read('ThinkingLevelPicker.tsx')
const modelSrc = read('thinkingLevelPickerModel.ts')
const modelPickerSrc = read('ModelPicker.tsx')
const chatSrc = read('ChatComposer.tsx')
const newTaskSrc = read('NewTaskPage.tsx')

let passed = 0
let failed = 0

function check(name, condition) {
  if (condition) {
    passed++
    console.log(`ok   ${name}`)
  } else {
    failed++
    console.log(`FAIL ${name}`)
  }
}

/**
 * Blank comments out, keeping every other byte and every newline in place, so
 * offsets still line up with the file. String and template literals are copied
 * verbatim: a `//` inside a URL is not a comment.
 */
function stripComments(src) {
  let out = ''
  let i = 0
  let quote = null
  while (i < src.length) {
    const c = src[i]
    const next = src[i + 1]
    if (quote) {
      out += c
      if (c === '\\') {
        out += next === undefined ? '' : next
        i += 2
        continue
      }
      if (c === quote) quote = null
      i++
      continue
    }
    if (c === '"' || c === "'" || c === '`') {
      quote = c
      out += c
      i++
      continue
    }
    if (c === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') i++
      continue
    }
    if (c === '/' && next === '*') {
      i += 2
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') out += '\n'
        i++
      }
      i += 2
      continue
    }
    out += c
    i++
  }
  return out
}

const countOf = (text, needle) => text.split(needle).length - 1

/**
 * Swap ONE needle for its replacement and return the new text.
 *
 * Asserts loudly: a stale needle throws instead of returning the input as-is, so
 * expectRed can never "prove" a guard green while feeding it nothing that changed.
 */
function mutate(source, needle, replacement) {
  if (typeof source !== 'string') throw new TypeError('mutate: source is not a string')
  assert.ok(typeof needle === 'string' && needle.length > 0, 'mutate: needle is empty')
  assert.ok(
    source.includes(needle),
    `mutate: needle not found: ${JSON.stringify(needle.slice(0, 60))}`,
  )
  return source.split(needle).join(replacement)
}

/**
 * Feed a pure guard a broken copy of the source. `mutate()` has already proven
 * the needle exists, and this asserts the text really changed, so a guard can
 * never be "proven" red against the untouched file.
 */
function expectRed(label, source, needle, replacement, guard) {
  const broken = mutate(source, needle, replacement)
  assert.notStrictEqual(broken, source, `mutate changed nothing: ${label}`)
  const failures = guard(broken)
  check(`red: ${label}`, failures.length > 0)
}

/** Every guard must pass on the file as shipped, or `red:` proves nothing. */
function expectGreen(label, source, guard) {
  const failures = guard(source)
  check(`green: ${label}`, failures.length === 0)
  for (const why of failures) console.log(`     ${why}`)
}

/** Body of `function name(` / `const name = `, brace-balanced. '' when absent. */
function bodyOf(src, name) {
  const re = new RegExp(`\\b(?:function|const)\\s+${name}\\b`)
  const match = re.exec(src)
  if (!match) return ''
  const open = src.indexOf('{', match.index)
  if (open < 0) return ''
  let depth = 0
  for (let i = open; i < src.length; i++) {
    const c = src[i]
    if (c === '{') depth++
    else if (c === '}') {
      depth--
      if (depth === 0) return src.slice(open, i + 1)
    }
  }
  return ''
}

/** Array literal assigned to `name` in `src`, as ['a','b'], or [] when absent. */
function arrayLiteralOf(src, name) {
  const at = src.indexOf(name)
  if (at < 0) return []
  // skip the `[]` in a type annotation (`: readonly X[] = [...]`)
  const assign = src.indexOf('= [', at)
  const open = assign < 0 ? -1 : assign + 2
  const close = open < 0 ? -1 : src.indexOf(']', open)
  if (close < 0) return []
  return [...src.slice(open + 1, close).matchAll(/'([^']+)'/g)].map((m) => m[1])
}
/* ── 1. the pure model ─────────────────────────────────────────────────────── */

check('the four levels are frozen in low < medium < high < ultra order',
  JSON.stringify(THINKING_UI_LEVELS) === JSON.stringify(['low', 'medium', 'high', 'ultra']))
check('an unset model reads as medium', DEFAULT_THINKING_LEVEL === 'medium')
check('the four Chinese labels are one frozen table',
  JSON.stringify(THINKING_LEVEL_LABELS_ZH) ===
    JSON.stringify({ low: '低', medium: '中', high: '高', ultra: '极致' }))
check('the label table itself is frozen', Object.isFrozen(THINKING_LEVEL_LABELS_ZH))
check('each level has its own composer.thinking.* key',
  THINKING_UI_LEVELS.every((level) => THINKING_LEVEL_LABEL_KEY[level] === `composer.thinking.${level}`))
check('the control name is its own key, not the assistant thinking pane',
  THINKING_LEVEL_CONTROL_LABEL_KEY === 'composer.thinking.label')

check('the strict level check accepts exactly the four',
  THINKING_UI_LEVELS.every((level) => isThinkingUiLevel(level)))
check('the strict level check rejects everything else',
  ['max', '', 'Low', ' medium', null, undefined, 0, 3, {}, [], true]
    .every((value) => !isThinkingUiLevel(value)))

check('the row key is provider::model', thinkingLevelKey('openai', 'gpt-5') === 'openai::gpt-5')
check('the row key round-trips', (() => {
  const parsed = parseThinkingLevelKey('openai::gpt-5')
  return parsed !== null && parsed.providerId === 'openai' && parsed.modelId === 'gpt-5'
})())
check('the row key splits at the FIRST separator, so a model id may hold one',
  (() => {
    const parsed = parseThinkingLevelKey('openai::ft::gpt-5')
    return parsed !== null && parsed.providerId === 'openai' && parsed.modelId === 'ft::gpt-5'
  })())
check('a key with an empty half is unparsable',
  ['::gpt-5', 'openai::', '::', 'openai', ''].every((bad) => parseThinkingLevelKey(bad) === null))

check('the frozen map shape is read as-is', (() => {
  const levels = normalizeThinkingLevels({ 'openai::gpt-5': 'high' })
  return levels['openai::gpt-5'] === 'high' && Object.keys(levels).length === 1
})())
check('a Result wrapper is unwrapped', (() => {
  const levels = normalizeThinkingLevels({ ok: true, value: { 'a::b': 'low' } })
  return levels['a::b'] === 'low'
})())
check('a Result wrapper with a levels field is unwrapped', (() => {
  const levels = normalizeThinkingLevels({ ok: true, value: { levels: { 'a::b': 'ultra' } } })
  return levels['a::b'] === 'ultra'
})())
check('a rejected envelope drops every level (no partial read)',
  Object.keys(normalizeThinkingLevels({ ok: false, value: { 'a::b': 'ultra' } })).length === 0)
check('a garbage host value never reaches the picker', (() => {
  const levels = normalizeThinkingLevels({ keep: 'high', bad: 'max', odd: 5, nil: null, obj: {} })
  return Object.keys(levels).length === 1 && levels.keep === 'high'
})())
check('a non-object payload reads as no stored levels',
  [null, undefined, 'high', 5, [], true].every((raw) => Object.keys(normalizeThinkingLevels(raw)).length === 0))

check('an unset key reads as medium', storedThinkingLevel({}, 'a::b') === 'medium')
check('a set key reads back its level', storedThinkingLevel({ 'a::b': 'ultra' }, 'a::b') === 'ultra')
check('a garbage stored level still reads as medium',
  storedThinkingLevel({ 'a::b': 'max' }, 'a::b') === 'medium')

check('an optimistic set does not mutate its input', (() => {
  const before = { 'a::b': 'low' }
  const after = withThinkingLevel(before, 'a::b', 'high')
  return before['a::b'] === 'low' && after['a::b'] === 'high'
})())
check('a revert puts the previous level back and touches nothing else', (() => {
  const levels = restoreThinkingLevel({ 'a::b': 'low', 'c::d': 'high' }, 'a::b', 'medium')
  return levels['a::b'] === 'medium' && levels['c::d'] === 'high'
})())
check('a revert drops a key that never had a stored level', (() => {
  const levels = restoreThinkingLevel({ 'a::b': 'low' }, 'a::b', undefined)
  return !('a::b' in levels) && Object.keys(levels).length === 0
})())
check('a revert of one key leaves a concurrent write for another model intact', (() => {
  const concurrent = withThinkingLevel({}, 'b::c', 'ultra')
  return restoreThinkingLevel(concurrent, 'a::b', undefined)['b::c'] === 'ultra'
})())

check('only an explicit { ok: false } counts as a refused write',
  [undefined, null, true, {}, { ok: true }, { value: 'x' }, 'x', 0]
    .every((raw) => thinkingLevelWriteAccepted(raw) === true) &&
    thinkingLevelWriteAccepted({ ok: false }) === false &&
    thinkingLevelWriteAccepted({ ok: false, error: 'E_X' }) === false)

check('a pick builds the frozen write shape', (() => {
  const write = chosenLevelWrite({ providerId: 'openai', modelId: 'gpt-5' }, 'high')
  return write !== null && write.providerId === 'openai' &&
    write.modelId === 'gpt-5' && write.level === 'high'
})())
check('a garbage level is refused, never coerced to medium',
  ['max', '', 'High', null, undefined, 0, {}]
    .every((value) => chosenLevelWrite({ providerId: 'o', modelId: 'm' }, value) === null))
check('an empty provider id is refused (no entry-less write)',
  chosenLevelWrite({ providerId: '', modelId: 'm' }, 'high') === null &&
    chosenLevelWrite({ providerId: '   ', modelId: 'm' }, 'high') === null)
check('an empty model id is refused',
  chosenLevelWrite({ providerId: 'p', modelId: '' }, 'high') === null &&
    chosenLevelWrite({ providerId: 'p', modelId: '  ' }, 'high') === null)
check('a non-string id is refused',
  chosenLevelWrite({ providerId: 1, modelId: 'm' }, 'high') === null &&
    chosenLevelWrite({ providerId: 'p', modelId: 2 }, 'high') === null)
check('a missing identity is refused',
  chosenLevelWrite(null, 'high') === null && chosenLevelWrite(undefined, 'high') === null)

check('a row has exactly four items, in the frozen order', (() => {
  const items = levelMenuItems('openai', 'gpt-5', 'medium')
  return items.length === 4 &&
    JSON.stringify(items.map((item) => item.value)) === JSON.stringify(THINKING_UI_LEVELS)
})())
check('exactly one item is current, and it is the one asked for', (() => {
  const items = levelMenuItems('openai', 'gpt-5', 'high')
  const current = items.filter((item) => item.current)
  return current.length === 1 && current[0].value === 'high'
})())
check('aria-selected is the string "true" on the current item only', (() => {
  const items = levelMenuItems('openai', 'gpt-5', 'ultra')
  return items.filter((item) => item.selected === 'true').length === 1 &&
    items.every((item) => item.selected === (item.current ? 'true' : 'false'))
})())
check('the items carry the frozen Chinese labels verbatim',
  JSON.stringify(levelMenuItems('o', 'm', 'low').map((item) => item.label)) ===
    JSON.stringify(['低', '中', '高', '极致']))
check('item ids are unique and name the row they belong to', (() => {
  const items = levelMenuItems('openai', 'gpt-5', 'low')
  const ids = items.map((item) => item.id)
  return new Set(ids).size === 4 && ids.every((id) => id.includes('openai::gpt-5'))
})())
check('two rows do not share item ids',
  levelMenuItems('a', 'm', 'low')[0].id !== levelMenuItems('b', 'm', 'low')[0].id)
/* keyboard algebra: arrows wrap, Home/End jump, Enter/Space pick, Escape closes. */

check('ArrowDown with nothing active starts at the first item',
  JSON.stringify(levelMenuKey('ArrowDown', -1, 4)) === JSON.stringify({ action: 'move', index: 0 }))
check('ArrowDown wraps past the last item',
  levelMenuKey('ArrowDown', 3, 4).index === 0)
check('ArrowDown moves one item',
  levelMenuKey('ArrowDown', 1, 4).index === 2)
check('ArrowUp with nothing active lands on the last item',
  levelMenuKey('ArrowUp', -1, 4).index === 3)
check('ArrowUp wraps below the first item',
  levelMenuKey('ArrowUp', 0, 4).index === 3)
check('Home jumps to the first item', JSON.stringify(levelMenuKey('Home', 2, 4)) === JSON.stringify({ action: 'move', index: 0 }))
check('End jumps to the last item', JSON.stringify(levelMenuKey('End', 2, 4)) === JSON.stringify({ action: 'move', index: 3 }))
check('Enter picks the active item and says which',
  JSON.stringify(levelMenuKey('Enter', 2, 4)) === JSON.stringify({ action: 'select', index: 2 }))
check('Space also picks the active item',
  JSON.stringify(levelMenuKey(' ', 1, 4)) === JSON.stringify({ action: 'select', index: 1 }))
check('Enter with nothing active picks nothing', levelMenuKey('Enter', -1, 4) === null)
check('Escape closes', JSON.stringify(levelMenuKey('Escape', 0, 4)) === JSON.stringify({ action: 'close' }))

check('keys the menu does not use stay with the browser', (() => {
  return ['Tab', 'a', 'A', 'PageDown', 'ArrowLeft', 'ArrowRight', '', 'F5'].every(
    (key) => levelMenuKey(key, 0, 4) === null,
  )
})())
check('a garbage key never throws', (() => {
  for (const key of [null, undefined, 0, 5, {}, [], true, NaN, Symbol('x')]) {
    try {
      if (levelMenuKey(key, 0, 4) !== null) return false
    } catch {
      return false
    }
  }
  return true
})())

/* bridge seam: absent everywhere outside electron unless preload exposed it. */

check('plain node has no thinking-level bridge', currentThinkingLevelBridge() === null)
check('a bag without the pair resolves to no bridge',
  resolveThinkingLevelBridge({}) === null &&
    resolveThinkingLevelBridge({ getThinkingLevels: () => {} }) === null &&
    resolveThinkingLevelBridge({ setThinkingLevel: () => {} }) === null &&
    resolveThinkingLevelBridge(null) === null &&
    resolveThinkingLevelBridge('api') === null)
check('the bridge accepts both spellings the preload lane may ship', (() => {
  const read = () => Promise.resolve({})
  const write = () => Promise.resolve({ ok: true })
  const bare = resolveThinkingLevelBridge({ getThinkingLevels: read, setThinkingLevel: write })
  const prefixed = resolveThinkingLevelBridge({
    modelAuthGetThinkingLevels: read,
    modelAuthSetThinkingLevel: write,
  })
  const wrong = resolveThinkingLevelBridge({ getThinkingLevels: read, setThinkingLevelLocal: write })
  return bare !== null && prefixed !== null && wrong === null
})())
const bridgeResult = await (async () => {
  const bridge = resolveThinkingLevelBridge({
    getThinkingLevels: () => ({ 'a::b': 'high' }),
    setThinkingLevel: () => ({ ok: true }),
  })
  if (bridge === null) return false
  const value = bridge.read()
  assert.ok(value instanceof Promise, 'read must stay thenable')
  const levels = normalizeThinkingLevels(await value)
  return levels['a::b'] === 'high'
})()
check('a resolved bridge read is a promise, never the raw value', bridgeResult)

/* the frozen Chinese labels: the one table, and the zh dict agrees with it. */

check('the zh dict renders the same four labels the table holds',
  THINKING_UI_LEVELS.every((level) => t('zh', THINKING_LEVEL_LABEL_KEY[level]) === THINKING_LEVEL_LABELS_ZH[level]))
check('en falls back through its own dict, not the Chinese labels',
  ['low', 'medium', 'high', 'ultra'].every((level) => t('en', `composer.thinking.${level}`) !== THINKING_LEVEL_LABELS_ZH[level]))
check('the control name is translated in both dicts',
  t('zh', THINKING_LEVEL_CONTROL_LABEL_KEY) !== THINKING_LEVEL_CONTROL_LABEL_KEY &&
    t('en', THINKING_LEVEL_CONTROL_LABEL_KEY) !== THINKING_LEVEL_CONTROL_LABEL_KEY)

/* LABEL INJECTION (#240 QA follow-up).
 *
 * The row used to render the frozen Chinese table whatever the renderer locale was,
 * so an English UI showed 低 / 中 / 高 / 极致. `levelMenuItems` now takes a typed label
 * resolver and the picker injects `t(locale, …)`. These checks pin both directions:
 * the injection really decides every painted label, and the frozen table survives
 * only as the no-injection default (so existing callers keep working).
 */
const enLevelLabel = (level) => t('en', THINKING_LEVEL_LABEL_KEY[level])
const zhLevelLabel = (level) => t('zh', THINKING_LEVEL_LABEL_KEY[level])
const labelsOf = (locale) =>
  levelMenuItems('openai', 'gpt-5', 'medium', (level) => t(locale, THINKING_LEVEL_LABEL_KEY[level]))
    .map((item) => item.label)

check('an English renderer renders the four English labels',
  JSON.stringify(labelsOf('en')) === JSON.stringify(['Low', 'Medium', 'High', 'Ultra']))
check('a Chinese renderer renders the frozen Chinese labels',
  JSON.stringify(labelsOf('zh')) === JSON.stringify(['低', '中', '高', '极致']))
check('English labels are never the hard-coded Chinese ones',
  labelsOf('en').every((label, index) => label !== THINKING_LEVEL_LABELS_ZH[THINKING_UI_LEVELS[index]]))
check('the injected resolver is the ONLY label source, called once per level', (() => {
  const seen = []
  const items = levelMenuItems('openai', 'gpt-5', 'high', (level) => {
    seen.push(level)
    return `<${level}>`
  })
  return JSON.stringify(seen) === JSON.stringify(THINKING_UI_LEVELS) &&
    items.every((item) => item.label === `<${item.value}>`)
})())
check('no resolver keeps the frozen Chinese table as the one default',
  JSON.stringify(levelMenuItems('openai', 'gpt-5', 'low').map((item) => item.label)) ===
    JSON.stringify(['低', '中', '高', '极致']))
check('injecting a label changes nothing but the label', (() => {
  const shape = (items) => items.map((item) => [item.value, item.current, item.selected, item.id])
  const plain = levelMenuItems('openai', 'gpt-5', 'high')
  const injected = levelMenuItems('openai', 'gpt-5', 'high', enLevelLabel)
  return JSON.stringify(shape(injected)) === JSON.stringify(shape(plain)) &&
    JSON.stringify(injected.map((item) => item.label)) !== JSON.stringify(plain.map((item) => item.label))
})())
check('the injected labels are the dict strings, not a second table',
  THINKING_UI_LEVELS.every((level) =>
    enLevelLabel(level) === t('en', THINKING_LEVEL_LABEL_KEY[level]) &&
    zhLevelLabel(level) === t('zh', THINKING_LEVEL_LABEL_KEY[level]) &&
    enLevelLabel(level) !== zhLevelLabel(level)))

/* ── 2. source guards ──────────────────────────────────────────────────────── */

const picker = stripComments(pickerSrc)
const model = stripComments(modelSrc)
const modelPicker = stripComments(modelPickerSrc)
const chat = stripComments(chatSrc)
const newTask = stripComments(newTaskSrc)

const SAVE_TOKEN = 'thinking.save(identity.providerId, identity.modelId, level)'
const STATIC_SPAN_TOKEN = '<span className="ft-thinking-level ft-thinking-level-static"'

const rowCtl = bodyOf(picker, 'ThinkingLevelRowControl')
const menuItemsBody = bodyOf(model, 'levelMenuItems')
const menuKeyBody = bodyOf(model, 'levelMenuKey')
const modelPickerRow = bodyOf(modelPicker, 'ModelPicker')

/**
 * Each guard takes text, returns [] when the rule holds, and one or more
 * human-readable sentences when it does not. expectRed() requires every one of
 * them to pass on today's source and one of them to fire on a broken copy.
 */

function composerGuardFailures(src) {
  const failures = []
  for (const mount of ['ChatComposer', 'NewTaskPage']) {
    const text = mount === 'ChatComposer' ? src : newTask
    const seat = text.indexOf('renderRowTrailing={')
    if (seat < 0) failures.push(`${mount}: the row seat (renderRowTrailing) is gone`)
    if (countOf(text, '<ThinkingLevelRowControl') !== 1) {
      failures.push(`${mount}: the row must mount exactly one level control`)
    }
    if (!text.includes('<ModelPicker')) failures.push(`${mount}: the model picker is gone`)
    if (text.includes('<ThinkingLevelPicker')) {
      failures.push(`${mount}: a second level picker is mounted beside the model picker`)
    }
    if (seat >= 0 && text.indexOf('<ThinkingLevelRowControl') < seat) {
      failures.push(`${mount}: the level control is mounted before the row seat`)
    }
    if (!text.includes('className="ft-composer-model"')) {
      failures.push(`${mount}: the composer model slot lost its class`)
    }
    if (!text.includes("from './ModelPicker'")) failures.push(`${mount}: the ModelPicker import is gone`)
  }
  return failures
}

/** 9b. the model module: frozen order, one label table, garbage-tight keys. */
function levelOrderGuardFailures(src, body) {
  const failures = []
  const levels = arrayLiteralOf(src, 'THINKING_UI_LEVELS')
  if (JSON.stringify(levels) !== JSON.stringify(['low', 'medium', 'high', 'ultra'])) {
    failures.push(`the frozen level order drifted: ${JSON.stringify(levels)}`)
  }
  if (!body.includes('THINKING_UI_LEVELS.map(')) {
    failures.push('levelMenuItems no longer walks the frozen level array')
  }
  if (THINKING_UI_LEVELS.some((level) => !src.includes(THINKING_LEVEL_LABELS_ZH[level]))) {
    failures.push(`the label table lost one of ${THINKING_UI_LEVELS.join(' / ')}`)
  }
  if (!/THINKING_LEVEL_LABELS_ZH\[level\]/.test(body)) {
    failures.push('levelMenuItems paints a label that is not looked up from the one table')
  }
  // The label must be RESOLVED, not baked in: a hard-coded label (Chinese or English)
  // is exactly how the row ended up ignoring the renderer locale.
  if (!body.includes('label: resolveLabel(level),')) {
    failures.push('levelMenuItems renders a label that did not come from the label resolver')
  }
  if (/label:\s*['"`]/.test(body)) {
    failures.push('levelMenuItems hard-codes a label instead of resolving it per locale')
  }
  if (!/ThinkingLevelLabelFor/.test(src)) {
    failures.push('the typed label injection (ThinkingLevelLabelFor) is gone')
  }
  return failures
}

/** 9c. the row control: a11y, current label, isolation, row write, absence. */
function menuGuardFailures(text) {
  const failures = []
  if (!text.includes('role="menuitemradio"')) {
    failures.push('the four items are not radio menu items')
  }
  if (!text.includes('aria-checked={item.selected}')) {
    failures.push('a radio item no longer says whether it is checked')
  }
  if (!/aria-label=\{`\$\{label\}: \$\{levelLabel\}`\}/.test(text)) {
    failures.push('the trigger lost its accessible name (control label + current level)')
  }
  if (!text.includes('title={`${label}: ${levelLabel}`}')) {
    failures.push('the trigger lost the hover title')
  }
  if (!text.includes('aria-haspopup="menu"')) {
    failures.push('the trigger no longer announces that it opens a menu')
  }
  if (countOf(text, 'role="menu"') !== 1) failures.push('the menu must be exactly one `role="menu"`')
  if (!text.includes('{item.label}')) failures.push('each item no longer paints the label the builder resolved')
  return failures
}

/** 9c2. the current level is painted in the CURRENT LOCALE, from the stored level. */
const LOCALE_TRIGGER_LABEL_TOKEN = 'const levelLabel = t(locale, THINKING_LEVEL_LABEL_KEY[current])'
const LOCALE_ITEM_LABEL_TOKEN = 't(locale, THINKING_LEVEL_LABEL_KEY[level])'

function currentLabelGuardFailures(text) {
  const failures = []
  if (!text.includes(LOCALE_TRIGGER_LABEL_TOKEN)) {
    failures.push(
      'the painted label no longer resolves through t(locale, THINKING_LEVEL_LABEL_KEY[current])',
    )
  }
  if (!text.includes('        {levelLabel}\n')) {
    failures.push('the trigger no longer paints the current level')
  }
  if (!text.includes('data-thinking-level-static={rowKey}')) {
    failures.push('the static span lost its row identity')
  }
  // The trigger label also feeds the no-bridge static span and the aria-label, so a
  // hard-coded Chinese table here is the whole #240 QA bug in one line.
  if (text.includes('THINKING_LEVEL_LABELS_ZH')) {
    failures.push('the picker paints the frozen Chinese labels again, ignoring the locale')
  }
  if (/['"`](低|中|高|极致)['"`]/.test(text)) {
    failures.push('a level label is hard-coded in the picker instead of coming from i18n')
  }
  return failures
}

/** 9c2b. the menu ITEM labels carry the locale too (they are built by the model). */
function itemLabelLocaleGuardFailures(text) {
  const failures = []
  if (!text.includes(LOCALE_ITEM_LABEL_TOKEN)) {
    failures.push('the level menu items no longer resolve their labels through t(locale, …)')
  }
  if (!text.includes('levelMenuItems(')) {
    failures.push('the level menu no longer goes through the pure item builder')
  }
  if (!text.includes('{item.label}')) {
    failures.push('each item no longer paints the label the builder resolved')
  }
  return failures
}

/** 9c3. isolation: a level press is never a model press. */
function isolationGuardFailures(text) {
  const failures = []
  if (!text.includes('event.stopPropagation()')) {
    failures.push('the menu does not stop propagation of its own events')
  }
  const isolates = countOf(text, 'onMouseDown={isolate}')
  if (isolates < 3) {
    failures.push(`only ${isolates} surfaces carry mousedown isolation (need the wrapper, button, menu)`)
  }
  if (countOf(text, 'onClick={isolate}') < 1) failures.push('the menu wrapper lost its click isolation')
  // The wrapper isolates every key EXCEPT Escape (Escape must reach the model listbox,
  // otherwise the level control becomes a dead end for a keyboard user).
  if (!text.includes("if (event.key !== 'Escape') event.stopPropagation()")) {
    failures.push('the wrapper lost its key isolation (or started swallowing Escape)')
  }
  if (!text.includes('onClick={isolate}')) failures.push('the wrapper lost its click isolation')
  return failures
}

/** 9c4. the write addresses THIS row identity and nothing else. */
function rowWriteGuardFailures(text) {
  const failures = []
  if (!text.includes(SAVE_TOKEN)) {
    failures.push('the pick no longer calls thinking.save with this row (providerId, modelId)')
  }
  if (!text.includes("const key = identity ? thinkingLevelKey(identity.providerId, identity.modelId) : ''")) {
    failures.push('the row key is not the provider::model key of this row identity')
  }
  if (text.includes('onChange(')) failures.push('the level control writes through the model selection path')
  if (text.includes('setModel')) failures.push('the level control mutates the model selection state')
  return failures
}

/** 9c5. absent bridge: no dead button, the level still shows as text. */
function absentBridgeGuardFailures(text) {
  const failures = []
  if (!text.includes('if (!thinking.available) {')) {
    failures.push('there is no absent-bridge branch left')
  }
  const branchAt = text.indexOf('if (!thinking.available) {')
  // the branch ends at its own closing brace, not 400 chars later: the control
  // that follows IS a <button> and must not be read as part of this branch.
  const branchEnd = text.indexOf('\n  }', branchAt)
  const branch = text.slice(branchAt, branchEnd < 0 ? branchAt + 400 : branchEnd)
  if (!branch.includes(STATIC_SPAN_TOKEN) || !branch.includes('</span>')) {
    failures.push('the absent-bridge branch no longer renders a static span')
  }
  if (branch.includes('<button')) {
    failures.push('the absent-bridge branch renders a button (a dead control)')
  }
  if (!branch.includes('{levelLabel}')) failures.push('the static level no longer shows the current level')
  return failures
}

/** Body of the JSX prop `prop={…}` on the element carrying `anchor`, brace-balanced. */
function propBodyAfter(text, anchor, prop) {
  const anchorAt = text.indexOf(anchor)
  if (anchorAt < 0) return ''
  const propAt = text.indexOf(`${prop}={`, anchorAt)
  if (propAt < 0) return ''
  const open = text.indexOf('{', propAt)
  if (open < 0) return ''
  let depth = 0
  for (let i = open; i < text.length; i++) {
    const c = text[i]
    if (c === '{') depth++
    else if (c === '}') {
      depth--
      if (depth === 0) return text.slice(open, i + 1)
    }
  }
  return ''
}

/** 9d. the ModelPicker host: listbox, sibling slot, bail-out, list stays open. */
function listboxGuardFailures(text) {
  const failures = []
  if (!text.includes('role="listbox"')) failures.push('the dropdown is no longer a listbox')
  if (countOf(text, 'role="option"') !== 1) failures.push('the rows are no longer listbox options')
  if (!text.includes('aria-selected={option.value === value}')) {
    failures.push('the rows no longer report their selected state')
  }
  if (!text.includes('tabIndex={index === active ? 0 : -1}')) {
    failures.push('the roving tabindex collapsed (every row a Tab stop, or none)')
  }
  if (/from 'antd'/.test(text)) failures.push('antd came back into the picker')
  return failures
}

/** the trailing slot is a SIBLING of the row activation target, never its child. */
function levelSlotSiblingGuardFailures(text) {
  const failures = []
  if (!text.includes('renderRowTrailing?.')) failures.push('the row no longer offers a trailing seat')
  const slotText = text.slice(text.indexOf('ft-composer-option-text'), text.indexOf('ft-composer-level-slot'))
  if (slotText.includes('{trailing}')) {
    failures.push('the level slot is painted inside the row text (a level press selects the model)')
  }
  return failures
}

/** opening or using the level menu must never close the model dropdown. */
function listboxStaysOpenGuardFailures(text, levelText) {
  const failures = []
  if (!text.includes('if (isLevelMenuNode(event.target)) return')) {
    failures.push('the row click no longer bails out on level-menu events')
  }
  if (!text.includes('ft-composer-level-slot')) failures.push('the level slot wrapper is gone')
  if (/closeList\([^)]*\)/.test(levelText)) {
    failures.push('the level control calls the model dropdown close path')
  }
  return failures
}

/**
 * 9e. The options-column scroll handler must dismiss a detached level menu WITHOUT
 * dismissing the picker it lives in.
 *
 * The click-away logic of BOTH popups listens for `mousedown` on `document` and asks
 * whether the event target is inside. Dispatching that event on `document` made
 * `event.target === document`, which is outside `rootRef` AND outside `listRef`, so
 * ModelPicker's own `onDocMouseDown` called `closeList(false)`: scrolling the list
 * closed the dropdown, and opening it with a below-the-fold model selected closed it
 * on frame 1 (the roving-row `scrollIntoView` fires a scroll). Dispatching on the
 * options column keeps `inside(target) === true` for the ModelPicker while still
 * sitting outside every row's level button and portaled level menu, so a detached
 * thinking-level menu is still dismissed by the scroll.
 */
const OPTIONS_ANCHOR = 'className="ft-model-picker-options"'

function optionsScrollGuardFailures(text) {
  const failures = []
  const handler = propBodyAfter(text, OPTIONS_ANCHOR, 'onScroll')
  if (handler === '') {
    failures.push('.ft-model-picker-options lost its onScroll handler (a detached level menu floats free)')
    return failures
  }
  if (handler.includes('document.dispatchEvent(')) {
    failures.push(
      'the options scroll dispatches mousedown on document: event.target is outside rootRef and listRef, so the ModelPicker closes itself on scroll / scrollIntoView',
    )
  }
  if (!handler.includes('event.currentTarget.dispatchEvent(')) {
    failures.push(
      'the options scroll no longer dispatches on event.currentTarget (inside listRef, outside the level menu)',
    )
  }
  if (!/new MouseEvent\('mousedown',\s*\{\s*bubbles:\s*true,?\s*\}\)/.test(handler)) {
    failures.push(
      'the options scroll no longer dispatches a bubbling mousedown (a non-bubbling event never reaches the document listeners)',
    )
  }
  return failures
}

/** every guard, on the untoched source it is supposed to accept. */
const GUARD_CASES = [
  ['ChatComposer mounts one row control', chat, composerGuardFailures],
  ['NewTaskPage mounts one row control', newTask, composerGuardFailures],
  ['frozen level order and the one label table', model, (src) => levelOrderGuardFailures(src, bodyOf(src, 'levelMenuItems'))],
  ['menu semantics and accessible name', picker, menuGuardFailures],
  ['the painted current level', picker, currentLabelGuardFailures],
  ['the item labels follow the locale', picker, itemLabelLocaleGuardFailures],
  ['press isolation', picker, isolationGuardFailures],
  ['the row write identity', picker, rowWriteGuardFailures],
  ['the absent-bridge static span', picker, absentBridgeGuardFailures],
  ['the model listbox', modelPicker, listboxGuardFailures],
  ['the level slot is a sibling', modelPicker, levelSlotSiblingGuardFailures],
  ['the model listbox stays open', modelPicker, (src) => listboxStaysOpenGuardFailures(src, rowCtl)],
  ['the options scroll keeps the picker open', modelPicker, optionsScrollGuardFailures],
]
for (const [label, source, guard] of GUARD_CASES) expectGreen(label, source, guard)

/** 9a. both composers mount exactly one control, in the row seat. */
const COMPOSER_CASES = [
  [
    'a second level picker mounted beside the model picker',
    '<ModelPicker',
    '<ThinkingLevelPicker locale={locale} /><ModelPicker',
  ],
  [
    'a level control mounted outside the row seat',
    '<ModelPicker',
    '<ThinkingLevelRowControl modelValue="" locale={locale} /><ModelPicker',
  ],
  [
    'the row control dropped from its seat',
    '<ThinkingLevelRowControl',
    '<SomeOtherControl',
  ],
  [
    'the row trailing seat removed',
    'renderRowTrailing={',
    'renderRowTrailingRemoved={',
  ],
]

for (const [label, needle, replacement] of COMPOSER_CASES) {
  expectRed(`ChatComposer: ${label}`, chat, needle, replacement, composerGuardFailures)
  expectRed(`NewTaskPage: ${label}`, newTask, needle, replacement, composerGuardFailures)
}
expectRed(
  'ChatComposer: the ModelPicker import dropped',
  chat,
  "import { ModelPicker } from './ModelPicker'",
  '',
  composerGuardFailures,
)
expectRed(
  'NewTaskPage: the composer-model class dropped',
  newTask,
  'className="ft-composer-model"',
  'className="ft-composer-model-unstyled"',
  composerGuardFailures,
)

/** 9b. the model module: frozen order, the one label table. */
const ORDER_LEVELS = "'low', 'medium', 'high', 'ultra'"
expectRed(
  'the frozen order shuffled (high before medium)',
  model,
  ORDER_LEVELS,
  "'low', 'high', 'medium', 'ultra'",
  (src) => levelOrderGuardFailures(src, menuItemsBody),
)
expectRed(
  'a fifth level invented',
  model,
  ORDER_LEVELS,
  "'low', 'medium', 'high', 'ultra', 'max'",
  (src) => levelOrderGuardFailures(src, menuItemsBody),
)
expectRed(
  'the items sorted instead of keeping the frozen order',
  model,
  'return THINKING_UI_LEVELS.map(',
  'return [...THINKING_UI_LEVELS].sort().map(',
  (src) => levelOrderGuardFailures(src, bodyOf(src, 'levelMenuItems')),
)
expectRed(
  'the item builder hard-codes a label',
  model,
  'label: resolveLabel(level),',
  "label: 'High',",
  (src) => levelOrderGuardFailures(src, bodyOf(src, 'levelMenuItems')),
)
expectRed(
  'the item builder hard-codes the Chinese table instead of the injected label',
  model,
  'label: resolveLabel(level),',
  'label: THINKING_LEVEL_LABELS_ZH[level],',
  (src) => levelOrderGuardFailures(src, bodyOf(src, 'levelMenuItems')),
)

/** 9c. the row control: a11y, isolation, write identity, absent bridge. */
expectRed(
  'the radio menu item role dropped',
  picker,
  'role="menuitemradio"',
  'role="menuitem"',
  menuGuardFailures,
)
expectRed(
  'the checked state dropped',
  picker,
  'aria-checked={item.selected}',
  '',
  menuGuardFailures,
)
expectRed(
  'the checked state frozen to a literal',
  picker,
  'aria-checked={item.selected}',
  'aria-checked={false}',
  menuGuardFailures,
)
expectRed(
  'the accessible name dropped from the trigger',
  picker,
  'aria-label={`${label}: ${levelLabel}`}',
  '',
  menuGuardFailures,
)
expectRed(
  'the accessible name no longer carries the level',
  picker,
  'aria-label={`${label}: ${levelLabel}`}',
  'aria-label={label}',
  menuGuardFailures,
)
expectRed(
  'the trigger stops announcing its menu',
  picker,
  'aria-haspopup="menu"',
  '',
  menuGuardFailures,
)
expectRed(
  'every stopPropagation() replaced with preventDefault()',
  picker,
  'stopPropagation()',
  'preventDefault()',
  isolationGuardFailures,
)
expectRed(
  'the press path loses its mousedown isolation',
  picker,
  'onMouseDown={isolate}',
  'onMouseDown={() => {}}',
  isolationGuardFailures,
)

expectRed(
  'the write no longer targets this row model id',
  picker,
  SAVE_TOKEN,
  "thinking.save(identity.providerId, '*', level)",
  rowWriteGuardFailures,
)
expectRed(
  'the write goes through the model selection path instead',
  picker,
  SAVE_TOKEN,
  'void onChange(level)',
  rowWriteGuardFailures,
)
expectRed(
  'the row key stops being the identity encoding',
  picker,
  "const key = identity ? thinkingLevelKey(identity.providerId, identity.modelId) : ''",
  "const key = modelLabel ?? ''",
  rowWriteGuardFailures,
)
expectRed(
  'the absent-bridge branch neutered (a dead control in the row)',
  picker,
  'if (!thinking.available) {',
  'if (false) {',
  absentBridgeGuardFailures,
)
expectRed(
  'the absent-bridge branch renders a button',
  picker,
  STATIC_SPAN_TOKEN,
  '<button className="ft-thinking-level ft-thinking-level-static"',
  absentBridgeGuardFailures,
)
expectRed(
  'the static level drops the current level text',
  picker,
  '        {levelLabel}\n      </span>',
  '        {rowKey}\n      </span>',
  absentBridgeGuardFailures,
)
expectRed(
  'the painted label stops following the renderer locale',
  picker,
  LOCALE_TRIGGER_LABEL_TOKEN,
  'const levelLabel = THINKING_LEVEL_LABELS_ZH[current]',
  currentLabelGuardFailures,
)
expectRed(
  'the painted label is pinned to a Chinese literal',
  picker,
  LOCALE_TRIGGER_LABEL_TOKEN,
  "const levelLabel = '高'",
  currentLabelGuardFailures,
)
expectRed(
  'the painted label always resolves against zh, whatever the locale',
  picker,
  LOCALE_TRIGGER_LABEL_TOKEN,
  "const levelLabel = t('zh', THINKING_LEVEL_LABEL_KEY[current])",
  currentLabelGuardFailures,
)
expectRed(
  'the menu items go back to the hard-coded Chinese table',
  picker,
  LOCALE_ITEM_LABEL_TOKEN,
  'THINKING_LEVEL_LABELS_ZH[level]',
  itemLabelLocaleGuardFailures,
)
expectRed(
  'the menu items are pinned to zh, whatever the locale',
  picker,
  LOCALE_ITEM_LABEL_TOKEN,
  "t('zh', THINKING_LEVEL_LABEL_KEY[level])",
  itemLabelLocaleGuardFailures,
)

/** 9d. the ModelPicker host: listbox, sibling slot, bail-out, list stays open. */
expectRed(
  'the listbox role dropped',
  modelPicker,
  'role="listbox"',
  'role="list"',
  listboxGuardFailures,
)
expectRed(
  'the option rows lost their role',
  modelPicker,
  'role="option"',
  'role="row"',
  listboxGuardFailures,
)
expectRed(
  'the option rows lost their selected state',
  modelPicker,
  'aria-selected={option.value === value}',
  '',
  listboxGuardFailures,
)
expectRed(
  'the roving tabindex collapsed',
  modelPicker,
  'tabIndex={index === active ? 0 : -1}',
  'tabIndex={0}',
  listboxGuardFailures,
)
expectRed(
  'an antd import crept back in',
  modelPicker,
  "import { createPortal } from 'react-dom'",
  "import { Select } from 'antd'\nimport { createPortal } from 'react-dom'",
  listboxGuardFailures,
)
expectRed(
  'the row trailing seat removed',
  modelPicker,
  'renderRowTrailing?.',
  'renderRowTrailingNever?.',
  levelSlotSiblingGuardFailures,
)
expectRed(
  'the level slot made a child of the row text',
  modelPicker,
  '<span className="ft-composer-option-label">{option.label}</span>',
  '<span className="ft-composer-option-label">{option.label}{trailing}</span>',
  levelSlotSiblingGuardFailures,
)
expectRed(
  'the row activation bail-out removed',
  modelPicker,
  'if (isLevelMenuNode(event.target)) return',
  'if (isLevelMenuNode(event.target)) void 0',
  (src) => listboxStaysOpenGuardFailures(src, rowCtl),
)
expectRed(
  'the level control closes the model dropdown on open',
  picker,
  'setMenuOpen((open) => !open)',
  'setMenuOpen((open) => !open) || closeList(true)',
  (src) => listboxStaysOpenGuardFailures(modelPicker, src),
)

/** 9e. the options scroll: closes a detached level menu, never the picker itself. */
expectRed(
  'the options scroll closes the ModelPicker itself (mousedown dispatched on document)',
  modelPicker,
  'event.currentTarget.dispatchEvent(ev)',
  'document.dispatchEvent(ev)',
  optionsScrollGuardFailures,
)
expectRed(
  'the options scroll closes nothing (no dispatch, detached level menu floats free)',
  modelPicker,
  'event.currentTarget.dispatchEvent(ev)',
  'void ev',
  optionsScrollGuardFailures,
)
expectRed(
  'the options scroll dispatches a non-bubbling mousedown (no document listener sees it)',
  modelPicker,
  "new MouseEvent('mousedown', { bubbles: true })",
  "new MouseEvent('mousedown')",
  optionsScrollGuardFailures,
)

/** 10. KEYBOARD REACH (#238, measured over CDP on a real window).
 *
 * Three defects were observed live and are now guarded:
 *   a. Tab on a model row CLOSED the list before the browser chose the next focus
 *      target, so the row (and its level button) unmounted mid-keypress and focus
 *      fell to <body> — the level control was mouse-only;
 *   b. with the level menu open the level BUTTON still held focus (the menu is an
 *      `aria-activedescendant` menu, never a focus target), yet the menu's key
 *      handler lived on the menu div: ArrowDown re-opened the menu and Enter toggled
 *      it shut without committing;
 *   c. a pick unmounted the focused menu item and focus fell to <body>, so the next
 *      Tab restarted at the top of the app.
 * Guards are source-shape on purpose: these are DOM focus transitions, and the only
 * harness that can observe them for real is the CDP acceptance run.
 */
function tabReachGuardFailures(text) {
  const failures = []
  if (!text.includes("rowRefs.current[index]?.querySelector<HTMLElement>('button')")) {
    failures.push('Tab no longer looks for the row level button')
  }
  if (!text.includes('if (!event.shiftKey) {')) failures.push('Tab no longer separates shift from forward')
  if (!text.includes('levelButton.focus()')) failures.push('Tab no longer focuses the level control')
  if (!text.includes('if (open) closeList(false)')) {
    failures.push('focus leaving the picker no longer closes the list')
  }
  return failures
}

function menuKeyOwnerGuardFailures(text) {
  const failures = []
  if (!text.includes('if (menuOpen) {')) failures.push('the level button no longer reads keys while its menu is open')
  if (countOf(text, 'handleMenuKey(event)') !== 2) {
    failures.push('the shared menu key handler is no longer reached from BOTH the button and the menu')
  }
  return failures
}

function focusAfterPickGuardFailures(text) {
  const failures = []
  if (!text.includes('btnRef.current?.focus()')) failures.push('a pick no longer returns focus to the level control')
  if (!text.includes('ref={btnRef}')) failures.push('the level button is no longer the focus target')
  return failures
}

function escapeLeavesGuardFailures(text) {
  const failures = []
  if (!text.includes("if (event.key !== 'Escape') event.stopPropagation()")) {
    failures.push('Escape is swallowed again, so it can never leave the model dropdown')
  }
  return failures
}

const KEYBOARD_CASES = [
  ['Tab reaches the row level control', modelPicker, tabReachGuardFailures],
  ['the button owns the open menu keys', picker, menuKeyOwnerGuardFailures],
  ['a pick returns focus', picker, focusAfterPickGuardFailures],
  ['Escape is not swallowed', picker, escapeLeavesGuardFailures],
]
for (const [label, source, guard] of KEYBOARD_CASES) expectGreen(label, source, guard)

// mutations = the exact pre-fix behaviours observed on the real window
expectRed(
  'the list is closed on Tab again (focus is lost with the row)',
  modelPicker,
  'if (!event.shiftKey) {',
  'if (event.shiftKey && false) {',
  tabReachGuardFailures,
)
expectRed(
  'Tab keeps preventDefault but stops moving focus into the level control',
  modelPicker,
  'levelButton.focus()',
  'void 0',
  tabReachGuardFailures,
)
expectRed(
  'the focus-out close removed (a listbox left open behind the caret)',
  modelPicker,
  'if (open) closeList(false)',
  'void 0',
  tabReachGuardFailures,
)
expectRed(
  'the menu keys only handled by the never-focused menu div',
  picker,
  'handleMenuKey(event)',
  'void 0',
  menuKeyOwnerGuardFailures,
)
expectRed(
  'focus is dropped to <body> after a pick',
  picker,
  'btnRef.current?.focus()',
  'void 0',
  focusAfterPickGuardFailures,
)
expectRed(
  'Escape swallowed again by the level control',
  picker,
  "if (event.key !== 'Escape') event.stopPropagation()",
  'event.stopPropagation()',
  escapeLeavesGuardFailures,
)

/** 11. PORTAL / CLIPPING (#238, measured on the real window).
 *
 * The composer card carries `overflow: hidden`. With the listbox and the level menu
 * painted inline, every row below the card's edge (and the bottom rungs of the menu)
 * was painted but NOT hit-testable: `elementFromPoint` at the button's centre returned
 * the page behind it. The fix is a portal to <body> plus `position: fixed` geometry;
 * these guards keep it from silently regressing to an inline popup.
 */
function portalGuardFailures(text) {
  const failures = []
  if (!text.includes('createPortal(')) failures.push('the popup is no longer portaled out of the clipping card')
  if (!text.includes('document.body,')) failures.push('the portal target is not document.body')
  if (!text.includes("position: 'fixed'")) failures.push('the portaled popup lost viewport-anchored positioning')
  if (!text.includes('window.innerHeight')) failures.push('the popup no longer knows the viewport height (no flip)')
  return failures
}

// The listbox dismissal must still recognise a press inside the PORTALED list and
// inside the PORTALED level menu, or the first level click would dismiss the list.
function portalDismissGuardFailures(text) {
  const failures = []
  if (!text.includes('listRef.current?.contains(node)')) {
    failures.push('a press inside the portaled listbox now counts as outside')
  }
  if (!text.includes('isLevelMenuNode(node)')) {
    failures.push('a press inside the portaled level menu now dismisses the list')
  }
  return failures
}

const PORTAL_CASES = [
  ['the model listbox is portaled', modelPicker, portalGuardFailures],
  ['the model listbox dismissal sees the portaled tree', modelPicker, portalDismissGuardFailures],
  ['the level menu is portaled', picker, portalGuardFailures],
]
for (const [label, source, guard] of PORTAL_CASES) expectGreen(label, source, guard)

expectRed(
  'the listbox painted inline again (clipped by the composer card)',
  modelPicker,
  'createPortal(',
  '(((x) => x)(',
  portalGuardFailures,
)
expectRed(
  'the portal target left at the trigger (still clipped)',
  modelPicker,
  'document.body,',
  'document.createElement("div"),',
  portalGuardFailures,
)
expectRed(
  'a press inside the portaled list dismisses it',
  modelPicker,
  'listRef.current?.contains(node)',
  'false',
  portalDismissGuardFailures,
)
expectRed(
  'the level menu back to inline absolute placement',
  picker,
  "position: 'fixed'",
  "position: 'absolute'",
  portalGuardFailures,
)

console.log(`\nthinkingLevelPicker selfcheck: ${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
