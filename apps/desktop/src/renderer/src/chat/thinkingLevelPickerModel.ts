// Pure model for the global seven-level thinking selector (issue #84).
//
// No React / antd / electron imports live in this file on purpose: the renderer
// selfcheck (`thinkingLevelPicker.selfcheck.mjs`) imports it with plain `node`,
// so the ordering/key/validation rules stay testable without a bundler.
//
// Contract (frozen in the #84 plan):
//   * UI levels are exactly the seven-rung global ladder
//     `minimal < low < medium < high < xhigh < max < ultra`. The order is a
//     product rule, so it is a frozen array and never derived from object keys.
//   * A missing/absent setting reads as `medium`; the UI never invents a level.
//   * Persistence is ONE global `thinkingLevel`, not a per-model map.
//   * Host values are validated on read: anything that is not one of the seven
//     strings normalizes to `medium`, so a stale/garbage value can never reach
//     the picker.
//   * The preload bridge is a seam owned by another lane: when it is absent the
//     picker still renders and degrades to the default without throwing.

export type ThinkingUiLevel =
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max'
  | 'ultra'

/** Frozen UI order — minimal < low < medium < high < xhigh < max < ultra. */
export const THINKING_UI_LEVELS: readonly ThinkingUiLevel[] = Object.freeze([
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
])

/** Missing setting resolves here. */
export const DEFAULT_THINKING_UI_LEVEL: ThinkingUiLevel = 'medium'

/** Back-compat alias for callers that still spell the default without `UI`. */
export const DEFAULT_THINKING_LEVEL: ThinkingUiLevel = DEFAULT_THINKING_UI_LEVEL

/**
 * i18n keys for the seven labels (极低 / 低 / 中 / 高 / 极高 / 最大 / 极致).
 * Deliberately a NEW `composer.thinking.level.*` namespace: `chat.thinking.*` is
 * the assistant thinking pane copy ("思考过程" / "Thinking") and must not be
 * reused for levels.
 */
export type ThinkingLevelLabelKey =
  | 'composer.thinking.level.minimal'
  | 'composer.thinking.level.low'
  | 'composer.thinking.level.medium'
  | 'composer.thinking.level.high'
  | 'composer.thinking.level.xhigh'
  | 'composer.thinking.level.max'
  | 'composer.thinking.level.ultra'

export const THINKING_LEVEL_LABEL_KEY: Readonly<Record<ThinkingUiLevel, ThinkingLevelLabelKey>> = Object.freeze({
  minimal: 'composer.thinking.level.minimal',
  low: 'composer.thinking.level.low',
  medium: 'composer.thinking.level.medium',
  high: 'composer.thinking.level.high',
  xhigh: 'composer.thinking.level.xhigh',
  max: 'composer.thinking.level.max',
  ultra: 'composer.thinking.level.ultra',
})

/** i18n key naming the control itself (accessible name / tooltip). */
export const THINKING_LEVEL_CONTROL_LABEL_KEY = 'composer.thinking.label'

type UnknownRecord = Record<string, unknown>

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null
}

/** Strict level check: only the seven exact strings are accepted. */
export function isThinkingUiLevel(value: unknown): value is ThinkingUiLevel {
  return typeof value === 'string' && (THINKING_UI_LEVELS as readonly string[]).includes(value)
}

/** Valid level -> itself; anything empty/unknown/invalid -> `medium`. */
export function normalizeThinkingUiLevel(value: unknown): ThinkingUiLevel {
  return isThinkingUiLevel(value) ? value : DEFAULT_THINKING_UI_LEVEL
}

/** i18n key for one level's label. */
export function thinkingLevelLabelKey(level: ThinkingUiLevel): ThinkingLevelLabelKey {
  return THINKING_LEVEL_LABEL_KEY[normalizeThinkingUiLevel(level)]
}

/** Frozen Chinese labels for the seven levels — the ONE fallback table. */
export const THINKING_LEVEL_LABELS_ZH: Readonly<Record<ThinkingUiLevel, string>> = Object.freeze({
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最大',
  ultra: '极致',
})

/** Position of a level in the frozen order (minimal = 0 … ultra = 6). */
export function thinkingLevelRank(level: ThinkingUiLevel): number {
  return THINKING_UI_LEVELS.indexOf(level)
}

/** True unless the host explicitly rejected the write (`{ ok: false }`). */
export function thinkingLevelWriteAccepted(raw: unknown): boolean {
  if (isRecord(raw) && raw.ok === false) return false
  return true
}

/** What a key press asks the level menu to do; `null` = not a level-menu key. */
export type LevelMenuKeyResult =
  | { readonly action: 'move'; readonly index: number }
  | { readonly action: 'select'; readonly index: number }
  | { readonly action: 'close' }
  | null

/**
 * Keyboard algebra for a level menu (APG menu flavour):
 *   ArrowDown / ArrowUp → move one item (wrapping)
 *   Home / End          → first / last
 *   Enter / Space       → pick the active item
 *   Escape              → close *this* menu and hand focus back to the button
 * Everything else returns `null`, so the caller keeps the browser default (Tab
 * leaving the menu, typing, …).
 *
 * Hardened on purpose: `active` may be -1 (nothing active yet → arrows open at
 * the first / last item), out of range after the list shrank, or `NaN` from a
 * synthetic event; none of those may throw inside a key handler.
 */
export function levelMenuKey(
  key: unknown,
  active: unknown,
  count: number,
): LevelMenuKeyResult {
  if (typeof key !== 'string' || !Number.isInteger(count) || count <= 0) return null
  const n = count
  // A garbage `active` is treated as "nothing active", never as an index.
  const at =
    typeof active === 'number' && Number.isInteger(active) && active >= 0 && active < n ? active : -1
  switch (key) {
    case 'ArrowDown':
      return { action: 'move', index: at < 0 ? 0 : (at + 1) % n }
    case 'ArrowUp':
      return { action: 'move', index: at < 0 ? n - 1 : (at - 1 + n) % n }
    case 'Home':
      return { action: 'move', index: 0 }
    case 'End':
      return { action: 'move', index: n - 1 }
    case 'Enter':
    case ' ':
      return at < 0 ? null : { action: 'select', index: at }
    case 'Escape':
      return { action: 'close' }
    default:
      return null
  }
}

/**
 * Is this DOM node part of the thinking-level picker or its menu? Used by the
 * model picker's dismissal predicate so a press on the level menu is not read
 * as an outside click. A bounded climb: a malformed node cannot spin forever.
 */
export function isLevelMenuNode(node: unknown): boolean {
  let cur: unknown = node
  for (let depth = 0; depth < 64; depth++) {
    if (!cur || typeof cur !== 'object') return false
    const el = cur as { getAttribute?: unknown; parentElement?: unknown }
    const getAttribute = typeof el.getAttribute === 'function' ? (el.getAttribute as (n: string) => unknown) : null
    if (getAttribute) {
      if (getAttribute.call(el, 'data-thinking-level-control') != null) return true
      if (getAttribute.call(el, 'data-thinking-level-menu') != null) return true
      if (getAttribute.call(el, 'data-ft-thinking-picker') != null) return true
      if (getAttribute.call(el, 'data-ft-thinking-menu') != null) return true
      if (getAttribute.call(el, 'data-ft-thinking-option') != null) return true
    }
    cur = (el as { parentElement?: unknown }).parentElement
  }
  return false
}

/** Global thinking-level IPC bridge (read raw value, write `{ level }`). */
export type GlobalThinkingLevelBridge = {
  read: () => Promise<unknown>
  write: (level: ThinkingUiLevel) => Promise<unknown>
}

const READ_NAMES = ['modelAuthGetThinkingLevel', 'getThinkingLevel'] as const
const WRITE_NAMES = ['modelAuthSetThinkingLevel', 'setThinkingLevel'] as const

type AnyFn = (...args: unknown[]) => unknown

function pickFn(target: UnknownRecord, names: readonly string[]): AnyFn | null {
  for (const name of names) {
    const fn = target[name]
    if (typeof fn === 'function') return fn as AnyFn
  }
  return null
}

/**
 * Resolve the global bridge off `window.api` (or any bag), or null when this
 * build has no global thinking-level IPC. Both the prefixed `modelAuth*` spelling
 * and the frozen bare spelling are accepted.
 */
export function resolveGlobalThinkingLevelBridge(api: unknown): GlobalThinkingLevelBridge | null {
  if (!isRecord(api)) return null
  const read = pickFn(api, READ_NAMES)
  const write = pickFn(api, WRITE_NAMES)
  if (!read || !write) return null
  return {
    read: () => Promise.resolve(read.call(api)),
    write: (level) => Promise.resolve(write.call(api, { level })),
  }
}

/** Safe global lookup — the renderer may be exercised in a non-electron context. */
export function currentGlobalThinkingLevelBridge(): GlobalThinkingLevelBridge | null {
  const globals = globalThis as unknown as { api?: unknown }
  return resolveGlobalThinkingLevelBridge(globals.api)
}
