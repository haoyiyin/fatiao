#!/usr/bin/env node
/**
 * chat/thinkingLevelPicker.selfcheck.mjs
 *
 * Run:
 *   node --import tsx apps/desktop/src/renderer/src/chat/thinkingLevelPicker.selfcheck.mjs
 *
 * Gate for issue #84: the single GLOBAL seven-level thinking selector beside the
 * composer model picker. Replaces the superseded #238 per-model row control.
 *
 * Covers:
 *   1. PURE MODEL — frozen 7-level ladder, medium default, validation/normalization,
 *      label keys, keyboard algebra over 7 items, global bridge seam.
 *   2. SOURCE GUARDS — the picker is standalone beside ModelPicker (not inside model
 *      rows), uses the shared module store, reads/writes the global IPC, portals its
 *      menu with placePopupHorizontally + vertical flip, exposes menuitemradio items
 *      with data hooks, supports local keyboard navigation, and adds NO document
 *      keydown listener.
 *   3. COMPOSER WIRING — both ChatComposer and NewTaskPage mount the picker to the
 *      right of ModelPicker and before the conversation.input.right slot, keeping the
 *      conversation.input.model override intact.
 *   4. I18N — zh/en labels exist and all 7 locale packs carry the level keys.
 *   5. NEGATIVE CONTROLS — every guard is fed a deliberately broken copy.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { t } from '../i18n/i18n.ts'
import {
  DEFAULT_THINKING_UI_LEVEL,
  THINKING_LEVEL_CONTROL_LABEL_KEY,
  THINKING_LEVEL_LABELS_ZH,
  THINKING_LEVEL_LABEL_KEY,
  THINKING_UI_LEVELS,
  currentGlobalThinkingLevelBridge,
  isLevelMenuNode,
  isThinkingUiLevel,
  levelMenuKey,
  normalizeThinkingUiLevel,
  resolveGlobalThinkingLevelBridge,
  thinkingLevelLabelKey,
  thinkingLevelWriteAccepted,
} from './thinkingLevelPickerModel.ts'

const here = dirname(fileURLToPath(import.meta.url))
const appDir = join(here, '..', '..', '..', '..')
const localesDir = join(appDir, 'src', 'renderer', 'src', 'i18n', 'locales')
const read = (name) => readFileSync(join(here, name), 'utf8')

const pickerSrc = read('ThinkingLevelPicker.tsx')
const modelSrc = read('thinkingLevelPickerModel.ts')
const modelPickerSrc = read('ModelPicker.tsx')
const chatSrc = read('ChatComposer.tsx')
const newTaskSrc = read('NewTaskPage.tsx')

const LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']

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

function mutate(source, needle, replacement) {
  assert.ok(typeof needle === 'string' && needle.length > 0, 'mutate: needle is empty')
  assert.ok(source.includes(needle), `mutate: needle not found: ${JSON.stringify(needle.slice(0, 60))}`)
  return source.split(needle).join(replacement)
}

function expectGreen(label, source, guard) {
  const failures = guard(source)
  check(`green: ${label}`, failures.length === 0)
  for (const why of failures) console.log(`     ${why}`)
}

function expectRed(label, source, needle, replacement, guard) {
  const broken = mutate(source, needle, replacement)
  assert.notStrictEqual(broken, source, `mutate changed nothing: ${label}`)
  check(`red: ${label}`, guard(broken).length > 0)
}

/* ── 1. pure model ─────────────────────────────────────────────────────────── */

check('the seven levels are frozen in minimal < low < medium < high < xhigh < max < ultra order',
  JSON.stringify(THINKING_UI_LEVELS) === JSON.stringify(LEVELS) && Object.isFrozen(THINKING_UI_LEVELS))
check('the default level is medium', DEFAULT_THINKING_UI_LEVEL === 'medium')
check('the Chinese label table holds all seven labels',
  JSON.stringify(THINKING_LEVEL_LABELS_ZH) === JSON.stringify({
    minimal: '极低', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最大', ultra: '极致',
  }) && Object.isFrozen(THINKING_LEVEL_LABELS_ZH))
check('each level maps to its composer.thinking.level.* key',
  LEVELS.every((level) => thinkingLevelLabelKey(level) === `composer.thinking.level.${level}`) &&
    THINKING_UI_LEVELS.every((level) => THINKING_LEVEL_LABEL_KEY[level] === thinkingLevelLabelKey(level)))
check('the control name key is composer.thinking.label',
  THINKING_LEVEL_CONTROL_LABEL_KEY === 'composer.thinking.label')
check('isThinkingUiLevel accepts exactly the seven',
  LEVELS.every((level) => isThinkingUiLevel(level)))
check('isThinkingUiLevel rejects off, case variants, empty and garbage',
  ['off', 'maximum', 'Low', ' medium', '', null, undefined, 0, 3, {}, [], true]
    .every((value) => !isThinkingUiLevel(value)))
check('normalizeThinkingUiLevel returns valid levels verbatim and folds invalid/empty to medium',
  LEVELS.every((level) => normalizeThinkingUiLevel(level) === level) &&
    ['off', 'maximum', '', null, undefined, 3, {}, []].every((v) => normalizeThinkingUiLevel(v) === 'medium'))

check('ArrowDown with nothing active starts at the first item',
  JSON.stringify(levelMenuKey('ArrowDown', -1, 7)) === JSON.stringify({ action: 'move', index: 0 }))
check('ArrowDown wraps past the seventh item', levelMenuKey('ArrowDown', 6, 7).index === 0)
check('ArrowUp with nothing active lands on the last item', levelMenuKey('ArrowUp', -1, 7).index === 6)
check('ArrowUp wraps below the first item', levelMenuKey('ArrowUp', 0, 7).index === 6)
check('Home jumps to minimal and End jumps to ultra',
  levelMenuKey('Home', 3, 7).index === 0 && levelMenuKey('End', 0, 7).index === 6)
check('Enter and Space select the active item',
  levelMenuKey('Enter', 4, 7).action === 'select' && levelMenuKey(' ', 2, 7).index === 2)
check('Escape closes the menu', levelMenuKey('Escape', 0, 7)?.action === 'close')
check('unrelated keys stay with the browser',
  ['Tab', 'a', 'PageDown', 'ArrowLeft', null, undefined, 5].every((key) => levelMenuKey(key, 0, 7) === null))

check('isLevelMenuNode recognises the new picker/menu markers',
  isLevelMenuNode({ getAttribute: (n) => (n === 'data-ft-thinking-option' ? 'high' : null) }) &&
    isLevelMenuNode({ getAttribute: (n) => (n === 'data-ft-thinking-picker' ? '1' : null) }) &&
    !isLevelMenuNode({ getAttribute: () => null }))

check('plain node has no global thinking bridge', currentGlobalThinkingLevelBridge() === null)
check('resolveGlobalThinkingLevelBridge accepts both spellings and rejects missing halves', (() => {
  const read = () => Promise.resolve('high')
  const write = () => Promise.resolve({ ok: true })
  const bare = resolveGlobalThinkingLevelBridge({ getThinkingLevel: read, setThinkingLevel: write })
  const prefixed = resolveGlobalThinkingLevelBridge({ modelAuthGetThinkingLevel: read, modelAuthSetThinkingLevel: write })
  const wrong = resolveGlobalThinkingLevelBridge({ getThinkingLevel: read, setThinkingLevelLocal: write })
  return bare !== null && prefixed !== null && wrong === null &&
    resolveGlobalThinkingLevelBridge({}) === null && resolveGlobalThinkingLevelBridge(null) === null
})())
const bridgeWrite = await (async () => {
  const calls = []
  const bridge = resolveGlobalThinkingLevelBridge({
    modelAuthGetThinkingLevel: () => 'high',
    modelAuthSetThinkingLevel: (args) => {
      calls.push(args)
      return { ok: true, value: { level: 'ultra' } }
    },
  })
  if (!bridge) return false
  const raw = await bridge.read()
  const res = await bridge.write('ultra')
  return raw === 'high' && thinkingLevelWriteAccepted(res) && calls.length === 1 &&
    JSON.stringify(calls[0]) === JSON.stringify({ level: 'ultra' })
})()
check('the global bridge read/write shape is raw string + { level }', bridgeWrite)
check('only an explicit { ok: false } is a refused write',
  thinkingLevelWriteAccepted(undefined) && thinkingLevelWriteAccepted({ ok: true }) &&
    !thinkingLevelWriteAccepted({ ok: false }))

/* ── 2. source guards ──────────────────────────────────────────────────────── */

const picker = stripComments(pickerSrc)
const model = stripComments(modelSrc)
const modelPicker = stripComments(modelPickerSrc)
const chat = stripComments(chatSrc)
const newTask = stripComments(newTaskSrc)

function standalonePickerGuardFailures(text) {
  const failures = []
  if (!text.includes('export function ThinkingLevelPicker')) failures.push('ThinkingLevelPicker component is gone')
  if (text.includes('ThinkingLevelRowControl')) failures.push('old per-row control is still referenced')
  if (!text.includes('data-ft-thinking-picker="1"')) failures.push('trigger lost its data-ft-thinking-picker hook')
  if (!text.includes('aria-haspopup="menu"')) failures.push('trigger no longer announces its menu')
  if (!text.includes('aria-expanded={open}')) failures.push('trigger no longer expresses expanded state')
  if (!text.includes('aria-label={`${controlLabel}: ${currentLabel}`}')) {
    failures.push('trigger lost its accessible name carrying the current level')
  }
  if (!text.includes('role="menuitemradio"')) failures.push('menu items are not radio menu items')
  if (!text.includes('aria-checked={checked}')) failures.push('menu items lost aria-checked')
  if (!text.includes('data-ft-thinking-option={item.level}')) failures.push('menu items lost their data-ft-thinking-option hook')
  if (!text.includes('{currentLabel}')) failures.push('trigger no longer paints the localized current level')
  if (!text.includes('THINKING_UI_LEVELS.map(')) failures.push('menu no longer walks the frozen seven-level array')
  return failures
}

function noBrainIconGuardFailures(text) {
  const failures = []
  if (/import\s*\{[^}]*\bBrainIcon\b[^}]*\}\s*from\s*['"]\.\/BrainIcon['"]/.test(text)) {
    failures.push('ThinkingLevelPicker imports BrainIcon again')
  }
  if (/<BrainIcon\b/.test(text)) failures.push('ThinkingLevelPicker renders BrainIcon again')
  if (text.includes('ft-thinking-picker-icon')) failures.push('ThinkingLevelPicker reintroduced .ft-thinking-picker-icon')
  return failures
}

function sharedStoreGuardFailures(text) {
  const failures = []
  if (!text.includes("let globalLevel: ThinkingUiLevel = DEFAULT_THINKING_UI_LEVEL")) {
    failures.push('module-level global level store is gone')
  }
  if (!text.includes('const subscribers = new Set<() => void>()')) {
    failures.push('module-level subscriber set is gone')
  }
  if (!text.includes('function loadGlobalThinkingLevel')) failures.push('shared read-once loader is gone')
  if (!text.includes('function saveGlobalThinkingLevel')) failures.push('shared optimistic saver is gone')
  if (!text.includes('if (globalLevel === next) commitLevel(previous)')) {
    failures.push('failed write no longer reverts the optimistic level')
  }
  if (!text.includes('async function saveGlobalThinkingLevel') || !text.includes('commitLevel(next)')) {
    failures.push('optimistic update is gone')
  }
  return failures
}

function bridgeUsageGuardFailures(text, modelText) {
  const failures = []
  if (!text.includes('modelAuthGetThinkingLevel?.()') || !text.includes('getThinkingLevel?.()')) {
    failures.push('picker no longer reads via modelAuthGetThinkingLevel ?? getThinkingLevel')
  }
  if (!text.includes('modelAuthSetThinkingLevel?.({ level })') || !text.includes('setThinkingLevel?.({ level })')) {
    failures.push('picker no longer writes via modelAuthSetThinkingLevel({ level }) ?? setThinkingLevel({ level })')
  }
  if (!modelText.includes("const READ_NAMES = ['modelAuthGetThinkingLevel', 'getThinkingLevel']")) {
    failures.push('global read bridge no longer accepts both spellings')
  }
  if (!modelText.includes("const WRITE_NAMES = ['modelAuthSetThinkingLevel', 'setThinkingLevel']")) {
    failures.push('global write bridge no longer accepts both spellings')
  }
  if (!modelText.includes('write.call(api, { level })')) {
    failures.push('write no longer sends { level }')
  }
  return failures
}

function portalGuardFailures(text) {
  const failures = []
  if (!text.includes('createPortal(')) failures.push('menu is no longer portaled')
  if (!text.includes('document.body,')) failures.push('portal target is not document.body')
  if (!text.includes('placePopupHorizontally({')) failures.push('menu no longer uses shared horizontal placement')
  if (!text.includes("align: 'right'")) failures.push('menu lost its right-edge anchor')
  if (!text.includes("position: 'fixed'")) failures.push('menu lost viewport-fixed positioning')
  if (!text.includes('window.innerHeight')) failures.push('menu no longer flips vertically using viewport height')
  if (!text.includes('left: `${left}px`,')) failures.push('resolved left is not applied')
  if (!text.includes('minWidth: `${minWidth}px`,')) failures.push('clamped minWidth is not applied')
  if (!text.includes('maxWidth: `${width}px`,')) failures.push('clamped maxWidth is not applied')
  return failures
}

function localKeyboardGuardFailures(text) {
  const failures = []
  if (!text.includes('onKeyDown={onTriggerKeyDown}')) failures.push('trigger lost its local onKeyDown handler')
  if (!text.includes('onKeyDown={onMenuKeyDown}')) failures.push('menu lost its local onKeyDown handler')
  if (!text.includes('levelMenuKey(event.key, activeIndex, THINKING_UI_LEVELS.length)')) {
    failures.push('keyboard handler no longer uses the shared levelMenuKey algebra')
  }
  if (/document\.addEventListener\(\s*['"]keydown['"]/.test(text) || /window\.addEventListener\(\s*['"]keydown['"]/.test(text)) {
    failures.push('added a global keydown listener (forbidden: overlay Escape ownership)')
  }
  if (!/document\.addEventListener\(\s*'mousedown'/.test(text)) {
    failures.push('outside-click mousedown dismissal is gone')
  }
  return failures
}

function modelLadderGuardFailures(text) {
  const failures = []
  const order = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']
  for (const level of order) {
    if (!text.includes(`'${level}'`)) failures.push(`frozen ladder lost ${level}`)
  }
  if (!text.includes("export const DEFAULT_THINKING_UI_LEVEL: ThinkingUiLevel = 'medium'")) {
    failures.push('default level is not medium')
  }
  return failures
}

function composerMountGuardFailures(text, mount) {
  const failures = []
  if (countOf(text, '<ThinkingLevelPicker') !== 1) failures.push(`${mount}: expected exactly one ThinkingLevelPicker mount`)
  if (countOf(text, '<ModelPicker') !== 1) failures.push(`${mount}: expected exactly one ModelPicker mount`)
  if (!text.includes('<ThinkingLevelPicker locale={locale} />')) failures.push(`${mount}: missing localized ThinkingLevelPicker mount`)
  if (text.includes('<ThinkingLevelRowControl') || text.includes('renderRowTrailing')) {
    failures.push(`${mount}: still wires the superseded per-row thinking control`)
  }
  const pickerAt = text.indexOf('<ThinkingLevelPicker')
  const modelPickerAt = text.indexOf('<ModelPicker')
  const rightSlotAt = text.indexOf('name="conversation.input.right"')
  if (!(modelPickerAt >= 0 && pickerAt > modelPickerAt && rightSlotAt > pickerAt)) {
    failures.push(`${mount}: ThinkingLevelPicker is not between ModelPicker and conversation.input.right`)
  }
  if (!text.includes('name="conversation.input.model"')) {
    failures.push(`${mount}: conversation.input.model slot override was removed`)
  }
  if (!text.includes('className="ft-composer-model"')) failures.push(`${mount}: model picker class was lost`)
  if (!text.includes("from './ThinkingLevelPicker'")) failures.push(`${mount}: ThinkingLevelPicker import is gone`)
  return failures
}

function modelPickerCleanGuardFailures(text) {
  const failures = []
  if (text.includes('renderRowTrailing')) failures.push('ModelPicker still has renderRowTrailing')
  if (text.includes('ThinkingLevelRowControl')) failures.push('ModelPicker still knows ThinkingLevelRowControl')
  if (!text.includes('role="listbox"') || !text.includes('role="option"')) {
    failures.push('ModelPicker listbox/option roles are gone')
  }
  if (!text.includes('locale: AppLocale')) failures.push('ModelPicker lost its locale prop for provider filter copy')
  return failures
}

const GUARDS = [
  ['standalone picker markup', picker, standalonePickerGuardFailures],
  ['no brain icon on the thinking trigger', picker, noBrainIconGuardFailures],
  ['shared global store + optimistic revert', picker, sharedStoreGuardFailures],
  ['global bridge usage', picker, (src) => bridgeUsageGuardFailures(src, model)],
  ['portal + viewport placement', picker, portalGuardFailures],
  ['local keyboard + no global keydown', picker, localKeyboardGuardFailures],
  ['frozen ladder + medium default', model, modelLadderGuardFailures],
  ['ChatComposer mounts picker beside ModelPicker', chat, (src) => composerMountGuardFailures(src, 'ChatComposer')],
  ['NewTaskPage mounts picker beside ModelPicker', newTask, (src) => composerMountGuardFailures(src, 'NewTaskPage')],
  ['ModelPicker has no per-row thinking seat', modelPicker, modelPickerCleanGuardFailures],
]
for (const [label, source, guard] of GUARDS) expectGreen(label, source, guard)

/* ── 3. i18n (zh/en + seven built-in locales) ─────────────────────────────────────────── */

check('zh renders all seven labels verbatim',
  JSON.stringify(LEVELS.map((l) => t('zh', thinkingLevelLabelKey(l)))) ===
    JSON.stringify(['极低', '低', '中', '高', '极高', '最大', '极致']))
check('en renders all seven labels',
  JSON.stringify(LEVELS.map((l) => t('en', thinkingLevelLabelKey(l)))) ===
    JSON.stringify(['Minimal', 'Low', 'Medium', 'High', 'Extra High', 'Max', 'Ultra']))
check('the control label is localized in zh/en',
  t('zh', THINKING_LEVEL_CONTROL_LABEL_KEY) === '思考强度' &&
    t('en', THINKING_LEVEL_CONTROL_LABEL_KEY) === 'Thinking')
for (const code of ['ar', 'es', 'ja', 'ko', 'ru', 'vi', 'zh-hant']) {
  const raw = readFileSync(join(localesDir, `${code}.json`), 'utf8')
  const data = JSON.parse(raw)
  const dict = data
  check(`built-in ${code}: carries composer.thinking.label and all seven level keys`,
    typeof dict?.[THINKING_LEVEL_CONTROL_LABEL_KEY] === 'string' &&
      dict[THINKING_LEVEL_CONTROL_LABEL_KEY].length > 0 &&
      LEVELS.every((level) => typeof dict?.[`composer.thinking.level.${level}`] === 'string' &&
        dict[`composer.thinking.level.${level}`].length > 0))
  check(`built-in ${code}: drops superseded 4-level keys`,
    ['low', 'medium', 'high', 'ultra'].every((lvl) => !(`composer.thinking.${lvl}` in dict)))
}

/* ── 4. negative controls ──────────────────────────────────────────────────── */

expectRed('trigger loses its data hook', picker, 'data-ft-thinking-picker="1"', 'data-ft-thinking-picker="0"', standalonePickerGuardFailures)
expectRed('aria-checked omitted', picker, 'aria-checked={checked}', '', standalonePickerGuardFailures)
expectRed('row control reintroduced', picker, 'export function ThinkingLevelPicker', 'export function ThinkingLevelRowControl', standalonePickerGuardFailures)
expectRed('BrainIcon import reintroduced', picker, "import { createPortal } from 'react-dom'",
  "import { createPortal } from 'react-dom'\nimport { BrainIcon } from './BrainIcon'", noBrainIconGuardFailures)
expectRed('thinking picker icon span reintroduced', picker,
  '<span className="ft-thinking-picker-value">{currentLabel}</span>',
  '<span className="ft-thinking-picker-icon" aria-hidden="true"><BrainIcon /></span>\n        <span className="ft-thinking-picker-value">{currentLabel}</span>',
  noBrainIconGuardFailures)
expectRed('subscriber set removed', picker, 'const subscribers = new Set<() => void>()', 'const subscribers = new Set()', sharedStoreGuardFailures)
expectRed('optimistic revert removed', picker, 'if (globalLevel === next) commitLevel(previous)', 'void previous', sharedStoreGuardFailures)
expectRed('write stops sending {level}', model, 'write.call(api, { level })', 'write.call(api)', (src) => bridgeUsageGuardFailures(picker, src))
expectRed('picker drops the prefixed read spelling', picker, 'api?.modelAuthGetThinkingLevel?.() ??', '', (src) => bridgeUsageGuardFailures(src, model))
expectRed('portal target changed', picker, 'document.body,', 'document.createElement("div"),', portalGuardFailures)
expectRed('horizontal helper dropped', picker, 'placePopupHorizontally({', 'privatePlace({', portalGuardFailures)
expectRed('global keydown listener added', picker, "document.addEventListener('mousedown', onDocMouseDown)",
  "document.addEventListener('keydown', onDocMouseDown)", localKeyboardGuardFailures)
expectRed('local trigger key handler removed', picker, 'onKeyDown={onTriggerKeyDown}', '', localKeyboardGuardFailures)
expectRed('default level changed', model, "export const DEFAULT_THINKING_UI_LEVEL: ThinkingUiLevel = 'medium'",
  "export const DEFAULT_THINKING_UI_LEVEL: ThinkingUiLevel = 'high'", modelLadderGuardFailures)
expectRed('ChatComposer places picker before ModelPicker', chat, '<ThinkingLevelPicker locale={locale} />', '<ThinkingLevelPicker locale={locale} /><ModelPicker', composerMountGuardFailures)
expectRed('ChatComposer drops picker', chat, '<ThinkingLevelPicker locale={locale} />', '', composerMountGuardFailures)
expectRed('NewTaskPage reintroduces renderRowTrailing', newTask, 'onOpen={refreshFatiaoAi}', 'onOpen={refreshFatiaoAi}\n              renderRowTrailing={() => null}', composerMountGuardFailures)
expectRed('ModelPicker regains renderRowTrailing', modelPicker, 'export type ModelPickerProps = {',
  'export type ModelPickerProps = {\n  renderRowTrailing?: (v: string) => JSX.Element | null', modelPickerCleanGuardFailures)

console.log(`\nthinkingLevelPicker selfcheck: ${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
