// Pure model for the per-model thinking-level picker (issue #238, Lane C).
//
// No React / antd / electron imports live in this file on purpose: the renderer
// selfcheck (`thinkingLevelPicker.selfcheck.mjs`) imports it with plain `node`,
// so the ordering/key/validation rules stay testable without a bundler.
//
// Contract (frozen in the issue plan):
//   * UI levels are exactly `low | medium | high | ultra`, ordered low < medium
//     < high < ultra. The order is a product rule, so it is a frozen array and
//     never derived from an object key order.
//   * A missing/absent setting reads as `medium`; the UI never invents a level.
//   * Persistence is per `(providerId, modelId)` under `${providerId}::${modelId}`
//     — the exact encoding the model Select already emits — and never a global key.
//   * Host values are validated on read: anything that is not one of the four
//     strings is dropped, so a stale/garbage value can never reach the picker.
//   * The preload bridge is a seam owned by another lane: when it is absent the
//     picker degrades to "feature not available" instead of throwing.

export type ThinkingUiLevel = 'low' | 'medium' | 'high' | 'ultra'

/** Frozen UI order — low < medium < high < ultra. Never re-sort this. */
export const THINKING_UI_LEVELS: readonly ThinkingUiLevel[] = ['low', 'medium', 'high', 'ultra']

/** Missing setting resolves here. */
export const DEFAULT_THINKING_LEVEL: ThinkingUiLevel = 'medium'

/**
 * i18n keys for the four labels (低 / 中 / 高 / 极致). Deliberately a NEW
 * `composer.thinking.*` namespace: `chat.thinking.*` is the assistant thinking
 * pane copy ("思考过程" / "Thinking") and must not be reused for levels.
 */
export type ThinkingLevelLabelKey =
  | 'composer.thinking.low'
  | 'composer.thinking.medium'
  | 'composer.thinking.high'
  | 'composer.thinking.ultra'

export const THINKING_LEVEL_LABEL_KEY: Readonly<Record<ThinkingUiLevel, ThinkingLevelLabelKey>> = {
  low: 'composer.thinking.low',
  medium: 'composer.thinking.medium',
  high: 'composer.thinking.high',
  ultra: 'composer.thinking.ultra',
}

/** i18n key naming the control itself (accessible name / tooltip). */
export const THINKING_LEVEL_CONTROL_LABEL_KEY = 'composer.thinking.label'

type UnknownRecord = Record<string, unknown>

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null
}

/** Strict level check: only the four exact strings are accepted. */
export function isThinkingUiLevel(value: unknown): value is ThinkingUiLevel {
  return typeof value === 'string' && (THINKING_UI_LEVELS as readonly string[]).includes(value)
}

/** Position of a level in the frozen order (low = 0 … ultra = 3). */
export function thinkingLevelRank(level: ThinkingUiLevel): number {
  return THINKING_UI_LEVELS.indexOf(level)
}

/** `${providerId}::${modelId}` — same encoding the model Select option values use. */
export function thinkingLevelKey(providerId: string, modelId: string): string {
  return `${providerId}::${modelId}`
}

/**
 * Inverse of {@link thinkingLevelKey}: split at the FIRST separator so a model id
 * that itself contains `::` still round-trips exactly like `parseModelValue` does
 * for the model Select. Returns null when either half is empty.
 */
export function parseThinkingLevelKey(
  key: string,
): { providerId: string; modelId: string } | null {
  if (typeof key !== 'string') return null
  const at = key.indexOf('::')
  if (at <= 0) return null
  const providerId = key.slice(0, at)
  const modelId = key.slice(at + 2)
  if (!providerId || !modelId) return null
  return { providerId, modelId }
}

/**
 * Parse a `getThinkingLevels()` payload into a validated key→level map.
 *
 * Accepted shapes (the host bridge is still being wired by another lane, so the
 * renderer tolerates the frozen bare map plus the two common Result envelopes):
 *   * `{ 'openai::gpt-5': 'high' }`            — frozen shape
 *   * `{ ok: true, value: { …map } }`          — Result wrapper
 *   * `{ ok: true, value: { levels: {…} } }`   — Result + named field
 *
 * Unknown levels, non-string values and a failed envelope are all dropped rather
 * than surfaced: an invalid external value must never become UI state.
 */
export function normalizeThinkingLevels(raw: unknown): Record<string, ThinkingUiLevel> {
  let payload: unknown = raw
  if (isRecord(payload) && payload.ok === false) return {}
  if (isRecord(payload) && 'value' in payload) payload = payload.value
  if (isRecord(payload) && isRecord(payload.levels)) payload = payload.levels

  const out: Record<string, ThinkingUiLevel> = {}
  if (!isRecord(payload)) return out
  for (const [key, value] of Object.entries(payload)) {
    if (!key) continue
    if (isThinkingUiLevel(value)) out[key] = value
  }
  return out
}

/** Stored level for a model, or the `medium` default when unset/invalid. */
export function storedThinkingLevel(
  levels: Record<string, ThinkingUiLevel>,
  key: string,
): ThinkingUiLevel {
  const value = levels[key]
  return isThinkingUiLevel(value) ? value : DEFAULT_THINKING_LEVEL
}

/** Immutable set — used for the optimistic update before the host confirms. */
export function withThinkingLevel(
  levels: Record<string, ThinkingUiLevel>,
  key: string,
  level: ThinkingUiLevel,
): Record<string, ThinkingUiLevel> {
  return { ...levels, [key]: level }
}

/**
 * Undo one optimistic write: put `previous` back, or drop the key when the model
 * had no stored level before. Reverting only this key keeps a concurrent write
 * for another model intact, and never pins a value that was never persisted.
 */
export function restoreThinkingLevel(
  levels: Record<string, ThinkingUiLevel>,
  key: string,
  previous: unknown,
): Record<string, ThinkingUiLevel> {
  if (isThinkingUiLevel(previous)) return withThinkingLevel(levels, key, previous)
  const next = { ...levels }
  delete next[key]
  return next
}

/** True unless the host explicitly rejected the write (`{ ok: false }`). */
export function thinkingLevelWriteAccepted(raw: unknown): boolean {
  if (isRecord(raw) && raw.ok === false) return false
  return true
}

/** Argument bag for `setThinkingLevel` (frozen shape). */
export type ThinkingLevelWrite = {
  providerId: string
  modelId: string
  level: ThinkingUiLevel
}

/**
 * The renderer half of the frozen API shape:
 * `getThinkingLevels(): Promise<Record<string, ThinkingLevel>>` and
 * `setThinkingLevel({providerId, modelId, level})`.
 */
export type ThinkingLevelBridge = {
  read: () => Promise<unknown>
  write: (args: ThinkingLevelWrite) => Promise<unknown>
}

// Lane B owns the preload surface and may expose the frozen names either bare
// (`getThinkingLevels`) or in the repo's usual `modelAuth*` spelling. Both are
// accepted so the seam does not depend on which spelling lands.
const READ_NAMES = ['modelAuthGetThinkingLevels', 'getThinkingLevels'] as const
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
 * Resolve the bridge off `window.api` (or any bag), or null when this build has
 * no thinking-level IPC yet. Callers treat null as "feature unavailable": the
 * picker renders nothing and never throws on a missing preload member.
 */
export function resolveThinkingLevelBridge(api: unknown): ThinkingLevelBridge | null {
  if (!isRecord(api)) return null
  const read = pickFn(api, READ_NAMES)
  const write = pickFn(api, WRITE_NAMES)
  if (!read || !write) return null
  return {
    read: () => Promise.resolve(read.call(api)),
    write: (args) => Promise.resolve(write.call(api, args)),
  }
}

/** Safe global lookup — the renderer may be exercised in a non-electron context. */
export function currentThinkingLevelBridge(): ThinkingLevelBridge | null {
  const globals = globalThis as unknown as { api?: unknown }
  return resolveThinkingLevelBridge(globals.api)
}

// ─── Model picker (the level control lives INSIDE the model rows) ─────────────
//
// Product contract (user-confirmed, #238 correction):
//   · the model dropdown's own rows are the only place the level control exists;
//     there is no separate level picker beside the model Select (that one was
//     removed — it was a second, competing answer to "which level is this model
//     on?", and it let you change a level without seeing which model it was for);
//   · EVERY row shows that model's current level on its RIGHT edge, always, in
//     the current renderer locale's labels (`t(locale, THINKING_LEVEL_LABEL_KEY[level])`:
//     低/中/高/极致 in zh, Low/Medium/High/Ultra in en — #240 QA caught the
//     hard-coded Chinese that ignored an English UI);
//   · clicking the level control in a row opens ONLY the level menu for that row.
//     It must never select the model, never close the model dropdown, and its
//     menu's clicks/keys must never reach the model list (event isolation is
//     structural below, not a promise in the UI layer);
//   · picking a level writes immediately, and only that row's
//     `(providerId, modelId)` entry changes;
//   · the add-model row keeps its own identity and has no level control.
//
// This module holds the pure parts: row building, the level menu's item model +
// keyboard algebra hardened against garbage, and the event predicates that decide
// "is this event a level-menu event, not a model-list event?".

/**
 * Renders one level's label. The picker injects
 * `t(locale, THINKING_LEVEL_LABEL_KEY[level])` so every painted label follows the
 * renderer locale; the pure model stays locale-agnostic and only supplies the
 * frozen Chinese table as its default (see {@link levelMenuItems}).
 */
export type ThinkingLevelLabelFor = (level: ThinkingUiLevel) => string

/** One row of the level menu. */
export type ThinkingLevelMenuItem = {
  readonly value: ThinkingUiLevel
  /** Label rendered by whoever built this item — locale-resolved, never a 2nd table. */
  readonly label: string
  /** `true` for the level that model is currently on. */
  readonly current: boolean
  /** `aria-selected` string: the current level is the only selected item. */
  readonly selected: 'true' | 'false'
  /** Stable DOM id, used for `aria-activedescendant`. */
  readonly id: string
}

/** Frozen Chinese labels for the four levels — the ONE table (never re-declared).
 *  It is also what `zh` renders, which the selfcheck cross-checks against the dict. */
export const THINKING_LEVEL_LABELS_ZH: Readonly<Record<ThinkingUiLevel, string>> = Object.freeze({
  low: '低',
  medium: '中',
  high: '高',
  ultra: '极致',
})

/**
 * Items for one row's level menu: exactly four levels, frozen order, current marked.
 *
 * `labelFor` is the typed label injection: the picker passes a `t(locale, …)`
 * lookup so an English renderer never paints 低 / 中 / 高 / 极致 (the exact defect
 * #240 QA found on a real Mac). When it is omitted the frozen Chinese table is the
 * single fallback — never a second copy of any label — so order, `current`,
 * `selected` and ids are identical with or without an injection.
 */
export function levelMenuItems(
  providerId: string,
  modelId: string,
  current: ThinkingUiLevel,
  labelFor?: ThinkingLevelLabelFor,
): ThinkingLevelMenuItem[] {
  const key = thinkingLevelKey(providerId, modelId)
  // Resolved inside the body on purpose: the frozen table stays the ONE fallback in
  // here, so a caller that forgets to inject cannot invent a third label table.
  const resolveLabel: ThinkingLevelLabelFor =
    labelFor ?? ((level) => THINKING_LEVEL_LABELS_ZH[level])
  return THINKING_UI_LEVELS.map((level) => ({
    value: level,
    label: resolveLabel(level),
    current: level === current,
    selected: level === current ? 'true' : 'false',
    id: `ft-thinking-level-${key}-${level}`,
  }))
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
 * Is this DOM node part of a level control / level menu (as opposed to the model
 * list itself)? Used by the model list layer to swallow events that belong to the
 * nested level UI. A bounded climb: a malformed node cannot spin this forever.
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
    }
    cur = (el as { parentElement?: unknown }).parentElement
  }
  return false
}

/**
 * The write for one pick: `identity` is the row's identity and `picked` MUST be
 * one of the four frozen levels. Anything else is refused (`null`) rather than
 * coerced — a garbage event must never write `medium` over a real choice, and
 * must never invent an empty-id entry.
 */
export function chosenLevelWrite(
  identity: { providerId?: unknown; modelId?: unknown } | null | undefined,
  picked: unknown,
): ThinkingLevelWrite | null {
  if (!identity || !isThinkingUiLevel(picked)) return null
  const { providerId, modelId } = identity
  if (typeof providerId !== 'string' || typeof modelId !== 'string') return null
  if (providerId.trim() === '' || modelId.trim() === '') return null
  return { providerId, modelId, level: picked }
}
